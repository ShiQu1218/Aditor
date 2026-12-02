//! WASAPI audio (task B3): system loopback and microphone, each converted to 48 kHz stereo f32,
//! aligned using QPC and mixed into one track (spec §2.4, R7).
//!
//! The scaffold defines the interface; implementations must preserve signatures.

pub mod mix;
mod process;

use std::marker::PhantomData;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender, TryRecvError, TrySendError};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
use windows::Win32::Foundation::{CloseHandle, HANDLE, RPC_E_CHANGED_MODE, WAIT_FAILED};
use windows::Win32::Media::Audio::{
    eCapture, eConsole, eRender, EDataFlow, IAudioCaptureClient, IAudioClient, IMMDevice,
    IMMDeviceEnumerator, MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY,
    AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR, AUDCLNT_SHAREMODE_SHARED,
    AUDCLNT_STREAMFLAGS_EVENTCALLBACK, AUDCLNT_STREAMFLAGS_LOOPBACK, DEVICE_STATE,
    DEVICE_STATE_ACTIVE, DEVICE_STATE_DISABLED, DEVICE_STATE_NOTPRESENT, DEVICE_STATE_UNPLUGGED,
    WAVEFORMATEX, WAVEFORMATEXTENSIBLE,
};
use windows::Win32::Media::KernelStreaming::{KSDATAFORMAT_SUBTYPE_PCM, WAVE_FORMAT_EXTENSIBLE};
use windows::Win32::Media::Multimedia::{KSDATAFORMAT_SUBTYPE_IEEE_FLOAT, WAVE_FORMAT_IEEE_FLOAT};
use windows::Win32::System::Com::StructuredStorage::{PropVariantClear, PropVariantToStringAlloc};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
    COINIT_MULTITHREADED, STGM_READ,
};
use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};

use crate::clock::{now_ticks, TICKS_PER_SEC};
use crate::protocol::{AudioDevice, AudioDevices};
use crate::types::{AudioConfig, RenderSource, AUDIO_RATE, AUDIO_SOURCE_GRACE_FRAMES};
use mix::{
    frames_from_ticks, ticks_from_frames, Format, Resampler, Sample, Timeline, BLOCK_FRAMES,
};

const PACKET_CAPACITY: usize = 32;
const MIX_PERIOD: Duration =
    Duration::from_nanos(BLOCK_FRAMES as u64 * 1_000_000_000 / AUDIO_RATE as u64);

#[cfg(test)]
thread_local! {
    static MIX_ITERATIONS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

/// Called on the audio thread; must not block. `interleaved` is 48 kHz stereo f32; `pts` is the first sample tick.
pub trait AudioSink: Send {
    fn on_audio(&mut self, interleaved: &[f32], pts: i64);
}

pub fn list_devices() -> Result<AudioDevices> {
    let _apartment = Apartment::enter()?;
    let enumerator = enumerator()?;
    // Each flow is listed on its own so one broken endpoint list cannot hide the other.
    Ok(AudioDevices {
        render: devices(&enumerator, eRender).unwrap_or_else(|error| {
            eprintln!("Failed to list audio output devices: {error:#}");
            Vec::new()
        }),
        capture: devices(&enumerator, eCapture).unwrap_or_else(|error| {
            eprintln!("Failed to list audio input devices: {error:#}");
            Vec::new()
        }),
    })
}

pub struct AudioCapture {
    stop: Arc<AtomicBool>,
    workers: Vec<JoinHandle<()>>,
    warnings: Receiver<AudioWarning>,
    warning_tx: SyncSender<AudioWarning>,
}

/// A user-visible audio degradation. The session turns these into one warning event each.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioWarning {
    pub code: &'static str,
    pub message: String,
}

fn source_lost_warning(mic: bool, error: &anyhow::Error) -> AudioWarning {
    let source = if mic { "Microphone" } else { "System audio" };
    // An unplugged or renamed device is not a capture crash; keep the retry, but report it as missing.
    if format!("{error:#}").contains("audio_device_missing:") {
        return AudioWarning {
            code: "audio_device_missing",
            message: format!(
                "{source} device was not found; recording will continue with silence for that source and retry the selected device: {error:#}"
            ),
        };
    }
    AudioWarning {
        code: "audio_source_lost",
        message: format!(
            "{source} capture stopped unexpectedly; continuing to record video with silence for that source and retrying the selected device: {error:#}"
        ),
    }
}

/// Process-loopback variant of system audio.
#[derive(Clone, Copy)]
enum Loopback {
    /// Only the game's process tree.
    Game(u32),
    /// Everything except this process tree.
    Exclude(u32),
}

impl AudioCapture {
    /// `origin_ticks`: session start in QPC ticks; emitted pts = sample QPC − origin.
    #[allow(dead_code)] // Keep the existing device capture interface for integration tests.
    pub fn start(cfg: &AudioConfig, origin_ticks: i64, sink: Box<dyn AudioSink>) -> Result<Self> {
        Self::start_for_pid(cfg, 0, origin_ticks, sink)
    }

    pub fn start_for_pid(
        cfg: &AudioConfig,
        pid: u32,
        origin_ticks: i64,
        sink: Box<dyn AudioSink>,
    ) -> Result<Self> {
        cfg.validate().context("audio_failed: Invalid audio parameters")?;
        let (warning_tx, warnings) = mpsc::sync_channel(32);
        let mut capture = Self {
            stop: Arc::new(AtomicBool::new(false)),
            workers: Vec::new(),
            warnings,
            warning_tx,
        };
        let system = if cfg.render_enabled {
            let loopback = if cfg.render_source == RenderSource::Game {
                Some(Loopback::Game(pid))
            } else {
                // Process loopback has no endpoint choice, so exclusion applies only to the default device.
                cfg.exclude_pid
                    .filter(|_| cfg.render == "default")
                    .map(Loopback::Exclude)
            };
            Some(capture.spawn_endpoint(cfg.render.clone(), false, loopback)?)
        } else {
            None
        };
        let mut mic = if cfg.mic_enabled {
            Some(capture.spawn_endpoint(cfg.capture.clone(), true, None)?)
        } else {
            None
        };
        if let Some(mic) = &mut mic {
            mic.format.mono = cfg.mic_mono;
        }
        let config = cfg.clone();
        let stop = capture.stop.clone();
        let warning_tx = capture.warning_tx.clone();
        // Mix on a separate worker; WASAPI threads only copy packets and try_send without waiting for consumers.
        let worker = thread::Builder::new()
            .name("aditorrec-audio-mix".into())
            .spawn(move || {
                mix_loop(
                    system,
                    mic,
                    origin_ticks,
                    &config,
                    &stop,
                    sink,
                    warning_tx,
                )
            })
            .context("audio_failed: Failed to create mixing thread")?;
        capture.workers.push(worker);
        Ok(capture)
    }

    /// Returns pending warnings in order; startup warnings are queued before this returns.
    pub fn drain_warnings(&mut self) -> Vec<AudioWarning> {
        self.warnings.try_iter().collect()
    }

    pub fn stop(mut self) {
        self.shutdown();
    }

    fn spawn_endpoint(
        &mut self,
        id: String,
        mic: bool,
        loopback: Option<Loopback>,
    ) -> Result<Source> {
        anyhow::ensure!(
            !id.contains('\0'),
            "audio_failed: Audio device ID contains a NUL character"
        );
        let (packets_tx, packets_rx) = mpsc::sync_channel(PACKET_CAPACITY);
        let (ready_tx, ready_rx) = mpsc::sync_channel(1);
        let stop = Arc::clone(&self.stop);
        let warning_tx = self.warning_tx.clone();
        // The worker already reports open failures, so stall detection waits until the device is open.
        let unavailable = Arc::new(AtomicBool::new(true));
        let worker_unavailable = Arc::clone(&unavailable);
        let worker = thread::Builder::new()
            .name(
                if mic {
                    "aditorrec-mic"
                } else {
                    "aditorrec-loopback"
                }
                .into(),
            )
            .spawn(move || {
                let dropped = AtomicU64::new(0);
                let mut ready = Some(ready_tx);
                let mut warned = false;
                retry_source(&stop, |generation| {
                    let opened = match loopback {
                        Some(Loopback::Game(pid)) => EndpointStream::open_process(pid, true).or_else(|error| {
                            let _ = warning_tx.try_send(AudioWarning {
                                code: "game_audio_unavailable",
                                message: format!("Game-only audio unavailable; switched to system audio: {error:#}"),
                            });
                            EndpointStream::open(&id, false)
                        }),
                        // Older Windows builds lack process loopback; plain device loopback is the previous behavior.
                        Some(Loopback::Exclude(pid)) => EndpointStream::open_process(pid, false).or_else(|error| {
                            eprintln!("Excluding Aditor audio unavailable; recording all system audio: {error:#}");
                            EndpointStream::open(&id, false)
                        }),
                        None => EndpointStream::open(&id, mic),
                    };
                    // Retry only the selected ID: another microphone may not have consent.
                    let result = opened.and_then(|stream| {
                        worker_unavailable.store(false, Ordering::Release);
                        // Stall detection is suppressed while closed, so a later loss must warn again.
                        warned = false;
                        if let Some(ready) = ready.take() {
                            let _ = ready.send(());
                        }
                        stream.run(&packets_tx, &stop, &dropped, generation)
                    });
                    if let Err(error) = &result {
                        worker_unavailable.store(true, Ordering::Release);
                        if !warned {
                            let _ = warning_tx.try_send(source_lost_warning(mic, error));
                            warned = true;
                        }
                    }
                    if let Some(ready) = ready.take() {
                        let _ = ready.send(());
                    }
                    result
                });
                let dropped = dropped.load(Ordering::Relaxed);
                if dropped != 0 {
                    eprintln!("Audio capture queue dropped {dropped} packets");
                }
            })
            .context("audio_failed: Failed to create audio capture thread")?;
        self.workers.push(worker);
        match ready_rx.recv_timeout(Duration::from_secs(5)) {
            // A slow device open must not fail the recording; the worker keeps opening while silence is recorded.
            Err(RecvTimeoutError::Timeout) => {
                let error = anyhow::anyhow!("audio device startup still pending after 5 s");
                let _ = self.warning_tx.try_send(source_lost_warning(mic, &error));
            }
            Err(RecvTimeoutError::Disconnected) => {
                anyhow::bail!("audio_failed: Failed to wait for audio device startup")
            }
            Ok(()) => {}
        }
        let format = Format::new(AUDIO_RATE, 2, 8, Sample::Float(32), 3)?;
        let mut source = Source::new(format, packets_rx);
        source.unavailable = unavailable;
        Ok(source)
    }

    fn shutdown(&mut self) {
        self.stop.store(true, Ordering::Release);
        // Stop both sources and close senders first; the mixing thread drains the queue and fills the tail before exiting.
        for worker in self.workers.drain(..) {
            if worker.join().is_err() {
                eprintln!("audio_failed: Audio thread exited unexpectedly");
            }
        }
    }
}

impl Drop for AudioCapture {
    fn drop(&mut self) {
        self.shutdown();
    }
}

// Runs outside capture callbacks; keep retry and warning memory bounded even through a long outage.
fn retry_source(stop: &AtomicBool, mut attempt: impl FnMut(u64) -> Result<()>) {
    let mut generation = 0u64;
    while !stop.load(Ordering::Acquire) {
        generation = generation.wrapping_add(1);
        if attempt(generation).is_ok() {
            break;
        }
        // Only the failed endpoint worker waits; stop is checked every 10 ms.
        for _ in 0..100 {
            if stop.load(Ordering::Acquire) {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}

struct Apartment {
    initialized: bool,
    _thread: PhantomData<*mut ()>,
}

impl Apartment {
    fn enter() -> Result<Self> {
        // SAFETY: Initialize COM on this thread; successful calls are balanced by Drop on the same thread.
        let result = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if result != RPC_E_CHANGED_MODE {
            result.ok().context("Failed to initialize audio COM")?;
        }
        Ok(Self {
            initialized: result.is_ok(),
            _thread: PhantomData,
        })
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        if self.initialized {
            // SAFETY: Only balance the successful CoInitializeEx on this thread.
            unsafe { CoUninitialize() };
        }
    }
}

struct TaskMem<T>(*mut T);

impl<T> Drop for TaskMem<T> {
    fn drop(&mut self) {
        // SAFETY: This pointer only wraps task allocator memory returned by WASAPI/COM and is freed exactly once.
        unsafe { CoTaskMemFree(Some(self.0.cast())) };
    }
}

fn task_string(value: PWSTR) -> Result<String> {
    let memory = TaskMem(value.0);
    // SAFETY: GetId and PropVariantToStringAlloc return valid NUL-terminated UTF-16 allocations.
    unsafe { PWSTR(memory.0).to_string() }.context("Audio device text is not valid UTF-16")
}

fn enumerator() -> Result<IMMDeviceEnumerator> {
    // SAFETY: The caller initialized COM; there is no outer aggregate, and the windows crate manages interfaces.
    unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
        .context("Failed to create audio device enumerator")
}

fn device_id(device: &IMMDevice) -> Result<String> {
    // SAFETY: device is a valid COM interface; task_string frees the returned allocation.
    task_string(unsafe { device.GetId() }.context("Failed to read audio device ID")?)
}

fn devices(enumerator: &IMMDeviceEnumerator, flow: EDataFlow) -> Result<Vec<AudioDevice>> {
    // SAFETY: The enumerator is valid; only active endpoints and the default endpoint are queried.
    let (collection, default) = unsafe {
        (
            enumerator.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE)?,
            enumerator.GetDefaultAudioEndpoint(flow, eConsole).ok(),
        )
    };
    // A default endpoint whose ID cannot be read only loses its default mark.
    let default = default.as_ref().and_then(|device| device_id(device).ok());
    // SAFETY: collection is a valid COM collection.
    let count = unsafe { collection.GetCount() }?;
    let mut listed = Vec::with_capacity(count as usize);
    for index in 0..count {
        // SAFETY: index is within the collection.
        let read = unsafe { collection.Item(index) }
            .map_err(anyhow::Error::from)
            .and_then(|device| endpoint(&device, default.as_deref()));
        // Skip only the endpoint that failed; drivers with incomplete properties must not empty the whole list.
        match read {
            Ok(device) => listed.push(device),
            Err(error) => eprintln!("Skipping audio device {index}: {error:#}"),
        }
    }
    Ok(listed)
}

fn endpoint(device: &IMMDevice, default: Option<&str>) -> Result<AudioDevice> {
    let id = device_id(device)?;
    // Some drivers leave the friendly name empty or untyped; fall back to the ID so the device stays selectable.
    let name = friendly_name(device)
        .ok()
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| id.clone());
    Ok(AudioDevice {
        default: default == Some(id.as_str()),
        id,
        name,
    })
}

fn friendly_name(device: &IMMDevice) -> Result<String> {
    // SAFETY: device is a valid COM interface; properties are opened read-only.
    let mut name = unsafe {
        let properties = device.OpenPropertyStore(STGM_READ)?;
        properties.GetValue(&PKEY_Device_FriendlyName)?
    };
    // SAFETY: GetValue initializes name, which is cleared after string conversion regardless of success.
    let text = unsafe { PropVariantToStringAlloc(&name) }
        .map_err(anyhow::Error::from)
        .and_then(task_string);
    // SAFETY: This PROPVARIANT has not been cleared and will not be read again.
    unsafe { PropVariantClear(&mut name) }.context("Failed to release audio device property")?;
    text.context("Failed to read audio device name")
}

struct Event(HANDLE);

impl Drop for Event {
    fn drop(&mut self) {
        // SAFETY: This handle comes from a successful CreateEventW and is closed exactly once here.
        let _ = unsafe { CloseHandle(self.0) };
    }
}

struct EndpointStream {
    capture: IAudioCaptureClient,
    client: IAudioClient,
    event: Event,
    format: Format,
    _apartment: Apartment,
}

impl EndpointStream {
    fn open(id: &str, mic: bool) -> Result<Self> {
        if id.contains('\0') {
            bail!("Audio device ID contains a NUL character");
        }
        let apartment = Apartment::enter()?;
        let enumerator = enumerator()?;
        let wide: Vec<_> = id.encode_utf16().chain(Some(0)).collect();
        // SAFETY: COM is initialized and wide lives until the call returns; only system audio endpoints are used.
        let device = unsafe {
            if id == "default" {
                enumerator.GetDefaultAudioEndpoint(if mic { eCapture } else { eRender }, eConsole)
            } else {
                enumerator.GetDevice(PCWSTR(wide.as_ptr()))
            }
        }
        .map_err(|error| {
            // GetDevice reports an unknown ID as ELEMENT_NOT_FOUND, or E_INVALIDARG when the stored ID is malformed.
            let code = error.code().0 as u32;
            if code == 0x80070490 || (id != "default" && code == 0x80070057) {
                if id == "default" {
                    anyhow::anyhow!("audio_device_missing: No default audio device")
                } else {
                    anyhow::anyhow!("audio_device_missing: Specified audio device not found: {error}")
                }
            } else {
                anyhow::anyhow!("Specified audio device not found: {error}")
            }
        })?;
        // GetDevice also returns unplugged or disabled endpoints, whose Activate fails with AUDCLNT_E_DEVICE_INVALIDATED;
        // that is a missing device, not a lost capture. The default endpoint is always active.
        if id != "default" {
            // SAFETY: device is a valid COM interface.
            let state = unsafe { device.GetState() }.context("Failed to read audio device state")?;
            if let Some(error) = inactive_device_error(state) {
                bail!(error);
            }
        }
        // SAFETY: Activate the valid device's audio interface on this thread.
        let client: IAudioClient =
            unsafe { device.Activate(CLSCTX_ALL, None) }.context("Failed to activate audio device")?;
        // SAFETY: TaskMem owns the GetMixFormat allocation until Initialize returns.
        let raw = TaskMem(unsafe { client.GetMixFormat() }.context("Failed to get device mix format")?);
        let format = read_format(&raw)?;
        Self::initialize(client, raw.0, format, mic, apartment)
    }

    fn open_process(pid: u32, include: bool) -> Result<Self> {
        let apartment = Apartment::enter()?;
        let client = process::activate(pid, include)?;
        let raw = WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_IEEE_FLOAT as u16,
            nChannels: 2,
            nSamplesPerSec: AUDIO_RATE,
            nAvgBytesPerSec: AUDIO_RATE * 8,
            nBlockAlign: 8,
            wBitsPerSample: 32,
            cbSize: 0,
        };
        let format = Format::new(AUDIO_RATE, 2, 8, Sample::Float(32), 3)?;
        Self::initialize(client, &raw, format, false, apartment)
    }

    fn initialize(
        client: IAudioClient,
        raw: *const WAVEFORMATEX,
        format: Format,
        mic: bool,
        apartment: Apartment,
    ) -> Result<Self> {
        // SAFETY: Create an auto-reset event owned by this process without a name or security descriptor.
        let event = Event(unsafe { CreateEventW(None, false, false, None) }?);
        let flags =
            AUDCLNT_STREAMFLAGS_EVENTCALLBACK | if mic { 0 } else { AUDCLNT_STREAMFLAGS_LOOPBACK };
        // SAFETY: The format pointer remains valid until Initialize returns; shared event mode uses a zero period.
        let capture = unsafe {
            client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 0, 0, raw, None)?;
            client.SetEventHandle(event.0)?;
            client.GetService()?
        };
        let stream = Self {
            capture,
            client,
            event,
            format,
            _apartment: apartment,
        };
        // SAFETY: client is initialized and its event is configured.
        unsafe { stream.client.Start() }.context("Failed to start audio stream")?;
        Ok(stream)
    }

    fn run(
        &self,
        packets: &SyncSender<Packet>,
        stop: &AtomicBool,
        dropped: &AtomicU64,
        generation: u64,
    ) -> Result<()> {
        while !stop.load(Ordering::Acquire) {
            // SAFETY: event remains valid throughout the stream lifetime; the 10 ms timeout handles silent loopback.
            if unsafe { WaitForSingleObject(self.event.0, 10) } == WAIT_FAILED {
                return Err(windows::core::Error::from_thread().into());
            }
            loop {
                // SAFETY: capture is started and accessed only on this thread.
                if unsafe { self.capture.GetNextPacketSize() }? == 0 {
                    break;
                }
                let mut packet = self.copy_packet()?;
                // Inline format, no allocation; a full queue cannot lose the new stream format.
                packet.stream = Some((generation, self.format.clone()));
                if !enqueue(packets, packet, dropped) {
                    return Ok(());
                }
                if stop.load(Ordering::Acquire) {
                    break;
                }
            }
        }
        Ok(())
    }

    fn copy_packet(&self) -> Result<Packet> {
        let (mut data, mut frames, mut flags, mut qpc) = (std::ptr::null_mut(), 0, 0, 0);
        // SAFETY: All output pointers are valid; GetBuffer/ReleaseBuffer are paired on this thread only.
        unsafe {
            self.capture
                .GetBuffer(&mut data, &mut frames, &mut flags, None, Some(&mut qpc))
        }?;
        let result = (|| {
            // SAFETY: GetBuffer supplies frames complete frames, valid until ReleaseBuffer below.
            let bytes = unsafe { copy_packet_bytes(data, frames, flags, self.format.block_align) }?;
            let pts = if flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR.0 as u32 == 0 {
                i64::try_from(qpc).context("Audio QPC timestamp is out of range")?
            } else {
                now_ticks() - i64::from(frames) * TICKS_PER_SEC / i64::from(self.format.rate)
            };
            Ok(Packet {
                stream: None,
                bytes,
                frames,
                flags,
                pts,
            })
        })();
        // SAFETY: Balance the successful GetBuffer above, releasing the packet even if validation or copying fails.
        unsafe { self.capture.ReleaseBuffer(frames) }.context("Failed to release WASAPI packet")?;
        result
    }
}

/// Copies the packet length reported by GetBuffer rather than using the endpoint buffer capacity.
/// SAFETY: Non-silent data must point to frames * block_align readable bytes for this call.
unsafe fn copy_packet_bytes(
    data: *const u8,
    frames: u32,
    flags: u32,
    block_align: usize,
) -> Result<Vec<u8>> {
    if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 || frames == 0 {
        return Ok(Vec::new());
    }
    if data.is_null() {
        bail!("WASAPI returned a null audio data pointer");
    }
    let length = (frames as usize)
        .checked_mul(block_align)
        .filter(|length| *length <= isize::MAX as usize)
        .context("WASAPI packet byte length is out of range")?;
    // SAFETY: The caller guarantees readable packet data; the slice length fits in isize.
    Ok(unsafe { std::slice::from_raw_parts(data, length) }.to_vec())
}

impl Drop for EndpointStream {
    fn drop(&mut self) {
        // SAFETY: Interfaces are released on the same COM thread; release the event and apartment after Stop.
        let _ = unsafe { self.client.Stop() };
    }
}

/// The `audio_device_missing:` error for an endpoint that exists but cannot be opened, or None when it is active.
fn inactive_device_error(state: DEVICE_STATE) -> Option<String> {
    let reason = match state {
        DEVICE_STATE_ACTIVE => return None,
        DEVICE_STATE_DISABLED => "disabled",
        DEVICE_STATE_UNPLUGGED => "unplugged",
        DEVICE_STATE_NOTPRESENT => "not present",
        _ => "inactive",
    };
    Some(format!(
        "audio_device_missing: Specified audio device is {reason} (state {})",
        state.0
    ))
}

fn read_format(raw: &TaskMem<WAVEFORMATEX>) -> Result<Format> {
    if raw.0.is_null() {
        bail!("Device returned no audio format");
    }
    // SAFETY: GetMixFormat allocates at least a complete WAVEFORMATEX; read the packed structure unaligned.
    let format = unsafe { raw.0.read_unaligned() };
    let (float, mask) = if u32::from(format.wFormatTag) == WAVE_FORMAT_EXTENSIBLE {
        if usize::from(format.cbSize)
            < std::mem::size_of::<WAVEFORMATEXTENSIBLE>() - std::mem::size_of::<WAVEFORMATEX>()
        {
            bail!("WAVEFORMATEXTENSIBLE is too short");
        }
        // SAFETY: cbSize includes the complete extended format and the allocation remains valid.
        let extended = unsafe { raw.0.cast::<WAVEFORMATEXTENSIBLE>().read_unaligned() };
        let subformat = extended.SubFormat;
        if subformat != KSDATAFORMAT_SUBTYPE_PCM && subformat != KSDATAFORMAT_SUBTYPE_IEEE_FLOAT {
            bail!("Unsupported extended audio format");
        }
        (
            subformat == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT,
            extended.dwChannelMask,
        )
    } else {
        if format.wFormatTag != 1 && u32::from(format.wFormatTag) != WAVE_FORMAT_IEEE_FLOAT {
            bail!("Unsupported device audio format");
        }
        (u32::from(format.wFormatTag) == WAVE_FORMAT_IEEE_FLOAT, 0)
    };
    Format::new(
        format.nSamplesPerSec,
        format.nChannels,
        format.nBlockAlign,
        if float {
            Sample::Float(format.wBitsPerSample)
        } else {
            Sample::Pcm(format.wBitsPerSample)
        },
        mask,
    )
}

struct Packet {
    stream: Option<(u64, Format)>,
    bytes: Vec<u8>,
    frames: u32,
    flags: u32,
    pts: i64,
}

fn enqueue(sender: &SyncSender<Packet>, packet: Packet, dropped: &AtomicU64) -> bool {
    match sender.try_send(packet) {
        Ok(()) => true,
        Err(TrySendError::Full(_)) => {
            dropped.fetch_add(1, Ordering::Relaxed);
            true
        }
        Err(TrySendError::Disconnected(_)) => false,
    }
}

struct Source {
    format: Format,
    packets: Receiver<Packet>,
    resampler: Resampler,
    anchor: Option<i64>,
    input_frames: i64,
    output_frames: i64,
    generation: u64,
    pts_offset: Option<i64>,
    last_packet: Instant,
    stall_warned: bool,
    /// Set while the capture worker has no open stream; that failure is reported separately.
    unavailable: Arc<AtomicBool>,
}

impl Source {
    fn new(format: Format, packets: Receiver<Packet>) -> Self {
        Self {
            resampler: Resampler::new(format.rate),
            format,
            packets,
            anchor: None,
            input_frames: 0,
            output_frames: 0,
            generation: 0,
            pts_offset: None,
            last_packet: Instant::now(),
            stall_warned: false,
            unavailable: Arc::new(AtomicBool::new(false)),
        }
    }

    fn drain(&mut self, timeline: &mut Timeline, origin: i64) -> Result<bool> {
        for _ in 0..PACKET_CAPACITY {
            let packet = match self.packets.try_recv() {
                Ok(packet) => packet,
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => return Ok(false),
            };
            self.last_packet = Instant::now();
            self.stall_warned = false;
            self.convert(packet, timeline, origin)?;
        }
        Ok(true)
    }

    fn stalled(&mut self, now: Instant) -> bool {
        if self.unavailable.load(Ordering::Acquire) {
            // Measure a stall from when the device opens, not from the failed attempt.
            self.last_packet = now;
            return false;
        }
        if self.stall_warned || now.duration_since(self.last_packet) < Duration::from_secs(5) {
            return false;
        }
        self.stall_warned = true;
        true
    }

    fn convert(&mut self, mut packet: Packet, timeline: &mut Timeline, origin: i64) -> Result<()> {
        if let Some((generation, mut format)) = packet.stream.take() {
            if generation != self.generation {
                format.mono = self.format.mono;
                self.resampler = Resampler::new(format.rate);
                self.format = format;
                self.anchor = None;
                self.input_frames = 0;
                self.output_frames = 0;
                self.generation = generation;
                self.pts_offset = None;
            }
        }
        // Timestamp-error packets already contain wall QPC from copy_packet, not the device clock.
        if self.generation != 0 && packet.flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR.0 as u32 == 0
        {
            let offset = self.pts_offset.get_or_insert_with(|| {
                let current = now_ticks()
                    - i64::from(packet.frames) * TICKS_PER_SEC / i64::from(self.format.rate);
                // Rebase reset device clocks so recovered audio stays inside the bounded timeline.
                if current.abs_diff(packet.pts) > TICKS_PER_SEC as u64 {
                    current.saturating_sub(packet.pts)
                } else {
                    0
                }
            });
            packet.pts = packet.pts.saturating_add(*offset);
        }
        let expected = self
            .anchor
            .map(|anchor| anchor + self.input_frames * TICKS_PER_SEC / i64::from(self.format.rate));
        let discontinuity = packet.flags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY.0 as u32 != 0;
        // After a packet-free silent gap the sample clock lags the mixed-out cursor; trust the QPC fallback then.
        let stale = expected.is_some_and(|expected| frames_from_ticks(expected - origin) < timeline.cursor);
        let pts = if packet.flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR.0 as u32 != 0 && !discontinuity && !stale {
            expected.unwrap_or(packet.pts)
        } else {
            packet.pts
        };
        if discontinuity || expected.is_none_or(|expected| (expected - pts).abs() > 20_000) {
            self.anchor = Some(pts);
            self.input_frames = 0;
            self.output_frames = 0;
            self.resampler = Resampler::new(self.format.rate);
        }
        let samples = self.format.decode(
            &packet.bytes,
            packet.frames as usize,
            packet.flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 || packet.frames == 0,
        )?;
        let output = self.resampler.push(&samples);
        let anchor = self.anchor.context("Audio time anchor is not initialized")?;
        timeline.write(
            frames_from_ticks(anchor - origin) + self.output_frames,
            &output,
        );
        self.input_frames += i64::from(packet.frames);
        self.output_frames += output.len() as i64;
        Ok(())
    }
}

fn mix_loop(
    mut system: Option<Source>,
    mut mic: Option<Source>,
    origin: i64,
    config: &AudioConfig,
    stop: &AtomicBool,
    mut sink: Box<dyn AudioSink>,
    warnings: SyncSender<AudioWarning>,
) {
    // Keep startup packets that the AAC writer can still accept after its catch-up delay.
    let cursor = (frames_from_ticks(now_ticks() - origin)
        - AUDIO_SOURCE_GRACE_FRAMES
        - i64::from(AUDIO_RATE / 10))
    .max(0);
    let mut system_audio = Timeline::new(cursor);
    let mut mic_audio = Timeline::new(cursor);
    loop {
        #[cfg(test)]
        MIX_ITERATIONS.set(MIX_ITERATIONS.get() + 1);
        let system_status = system
            .as_mut()
            .map(|source| source.drain(&mut system_audio, origin));
        if let Some(Err(error)) = &system_status {
            eprintln!("audio_source_lost: System audio conversion failed: {error:#}");
            let _ = warnings.try_send(source_lost_warning(false, error));
        }
        if matches!(system_status, Some(Ok(false) | Err(_))) {
            system = None;
        }
        let mic_status = mic
            .as_mut()
            .map(|source| source.drain(&mut mic_audio, origin));
        if let Some(Err(error)) = &mic_status {
            eprintln!("audio_source_lost: Microphone conversion failed: {error:#}");
            let _ = warnings.try_send(source_lost_warning(true, error));
        }
        if matches!(mic_status, Some(Ok(false) | Err(_))) {
            mic = None;
        }
        // Loopback can legitimately stop delivering packets while the system is silent.
        if mic
            .as_mut()
            .is_some_and(|source| source.stalled(Instant::now()))
        {
            let _ = warnings.try_send(AudioWarning {
                code: "audio_capture_stalled",
                message: "Microphone capture has received no packets for five seconds; continuing to record video with silence for that source".into(),
            });
        }
        // Continue until the session stops: when all sources are gone we still emit silence so audio and video stay aligned.
        let finished = stop.load(Ordering::Acquire);
        let now = frames_from_ticks(now_ticks() - origin);
        while now > system_audio.cursor {
            let frames = if finished {
                BLOCK_FRAMES.min((now - system_audio.cursor) as usize)
            } else {
                BLOCK_FRAMES
            };
            if !finished
                && (system_audio.cursor + frames as i64 > now
                    || (system.is_some() && !system_audio.ready(frames, now, 1440))
                    || (mic.is_some() && !mic_audio.ready(frames, now, AUDIO_SOURCE_GRACE_FRAMES)))
            {
                break;
            }
            let pts = ticks_from_frames(system_audio.cursor);
            let samples = mix::mix(
                &system_audio.take(frames),
                &mic_audio.take(frames),
                config.render_gain,
                config.mic_gain,
                config.mic_mono,
            );
            sink.on_audio(&samples, pts);
        }
        if finished {
            break;
        }
        thread::sleep(MIX_PERIOD);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn measure_mixer_wakeups() {
        if std::env::var_os("ADITORREC_MEASURE_WAKEUPS").is_none() {
            return;
        }
        let stop = AtomicBool::new(false);
        let blocks = Arc::new(Mutex::new(Vec::new()));
        let (warnings, _observed) = mpsc::sync_channel(32);
        let start = Instant::now();
        MIX_ITERATIONS.set(0);
        thread::scope(|scope| {
            scope.spawn(|| {
                thread::sleep(Duration::from_secs(2));
                stop.store(true, Ordering::Release);
            });
            mix_loop(
                None,
                None,
                now_ticks(),
                &AudioConfig::default(),
                &stop,
                Box::new(Collect(blocks.clone())),
                warnings,
            );
        });
        assert!(blocks.lock().unwrap().len() >= 190);
        println!(
            "mixer iterations_per_sec={:.3} blocks={}",
            MIX_ITERATIONS.get() as f64 / start.elapsed().as_secs_f64(),
            blocks.lock().unwrap().len()
        );
    }
    use std::sync::Mutex;

    #[test]
    fn opening_failure_and_runtime_failure_retry_until_audio_recovers() {
        let stop = AtomicBool::new(false);
        let (sender, packets) = mpsc::sync_channel(PACKET_CAPACITY);
        let format = Format::new(48_000, 2, 8, Sample::Float(32), 3).unwrap();
        let mut source = Source::new(format.clone(), packets);
        let mut timeline = Timeline::new(0);
        let mut attempts = 0;
        retry_source(&stop, |generation| {
            attempts += 1;
            match attempts {
                1 => bail!("Specified audio device not found (0x80070490)"),
                2 => bail!("Failed to activate audio device: 0x88890004"),
                3 => {
                    let origin = now_ticks();
                    let mut audio = packet(origin, 0, 0.25, 480);
                    audio.stream = Some((generation, format.clone()));
                    sender.try_send(audio).unwrap();
                    source.drain(&mut timeline, origin)?;
                    assert_eq!(timeline.take(480), vec![[0.25; 2]; 480]);
                    bail!("GetNextPacketSize: device invalidated")
                }
                4 => {
                    // The worker keeps the sender alive during the outage, so mixing can continue.
                    assert!(source.drain(&mut timeline, 0)?);
                    assert_eq!(timeline.take(480), vec![[0.0; 2]; 480]);
                    let pts = now_ticks();
                    let origin = pts - ticks_from_frames(timeline.cursor);
                    let mut audio = packet(pts, 0, 0.5, 480);
                    audio.stream = Some((generation, format.clone()));
                    sender.try_send(audio).unwrap();
                    source.drain(&mut timeline, origin)?;
                    assert_eq!(timeline.take(480), vec![[0.5; 2]; 480]);
                    Ok(())
                }
                _ => panic!("successful run must stop retrying"),
            }
        });
        assert_eq!(attempts, 4);
    }

    #[test]
    fn reconnect_resets_format_resampler_clock_and_preserves_mono_after_queue_drop() {
        let (sender, packets) = mpsc::sync_channel(1);
        let mut format = Format::new(48_000, 2, 8, Sample::Float(32), 3).unwrap();
        format.mono = true;
        let mut source = Source::new(format, packets);
        let origin = now_ticks() - ticks_from_frames(480);
        let mut timeline = Timeline::new(0);
        source
            .convert(packet(origin, 0, 0.25, 480), &mut timeline, origin)
            .unwrap();
        assert_eq!(timeline.take(480), vec![[0.25; 2]; 480]);
        sender.try_send(packet(origin, 0, 0.0, 0)).unwrap();
        let recovered = || {
            let mut audio = packet(0, 0, 0.5, 960);
            audio.stream = Some((2, Format::new(96_000, 2, 8, Sample::Float(32), 3).unwrap()));
            audio
        };
        let dropped = AtomicU64::new(0);
        assert!(enqueue(&sender, recovered(), &dropped));
        assert_eq!(dropped.load(Ordering::Relaxed), 1);
        source.drain(&mut timeline, origin).unwrap();
        // Consume silence during the outage, then recover from a reset timestamp and a changed rate.
        assert_eq!(timeline.take(480), vec![[0.0; 2]; 480]);
        sender.try_send(recovered()).unwrap();
        let recovery_origin = now_ticks() - ticks_from_frames(timeline.cursor + 480);
        source.drain(&mut timeline, recovery_origin).unwrap();
        assert_eq!(source.format.rate, 96_000);
        assert!(source.format.mono);
        assert_eq!(source.output_frames, 480);
        assert!(source.pts_offset.unwrap() > 0);
        let start = frames_from_ticks(source.anchor.unwrap() - recovery_origin);
        assert!(start >= timeline.cursor);
        let gap = (start - timeline.cursor) as usize;
        assert_eq!(timeline.take(gap), vec![[0.0; 2]; gap]);
        assert_eq!(timeline.take(480), vec![[0.5; 2]; 480]);
        // A later timestamp-error packet is already wall QPC and must not get the reset offset twice.
        let flags = (AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR.0
            | AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY.0) as u32;
        let wall = now_ticks();
        let mut fallback = packet(wall, flags, 0.25, 960);
        fallback.stream = Some((2, Format::new(96_000, 2, 8, Sample::Float(32), 3).unwrap()));
        source
            .convert(fallback, &mut timeline, recovery_origin)
            .unwrap();
        assert_eq!(source.anchor, Some(wall));
    }

    #[test]
    fn retry_stops_without_reopening_after_stop() {
        let stop = AtomicBool::new(false);
        let mut attempts = 0;
        retry_source(&stop, |_| {
            attempts += 1;
            stop.store(true, Ordering::Release);
            bail!("device lost")
        });
        assert_eq!(attempts, 1);
    }

    #[test]
    fn missing_explicit_microphone_starts_silent_and_retains_validation() {
        let cfg = AudioConfig {
            render_enabled: false,
            mic_enabled: true,
            capture: "aditorrec-nonexistent-microphone".into(),
            ..AudioConfig::default()
        };
        let blocks = Arc::new(Mutex::new(Vec::new()));
        let mut capture =
            AudioCapture::start(&cfg, now_ticks(), Box::new(Collect(blocks.clone()))).unwrap();
        let warnings = capture.drain_warnings();
        assert_eq!(warnings.len(), 1);
        assert_eq!(warnings[0].code, "audio_device_missing");
        assert!(warnings[0].message.contains("Microphone"));
        thread::sleep(Duration::from_millis(250));
        capture.stop();
        let blocks = blocks.lock().unwrap();
        assert!(!blocks.is_empty());
        assert!(blocks.iter().flatten().all(|sample| *sample == 0.0));
        let invalid = AudioConfig {
            mic_gain: f32::NAN,
            ..cfg
        };
        assert!(AudioCapture::start(
            &invalid,
            now_ticks(),
            Box::new(Collect(Arc::new(Mutex::new(Vec::new()))))
        )
        .is_err());
        let invalid = AudioConfig {
            mic_gain: 1.0,
            capture: "bad\0id".into(),
            ..invalid
        };
        assert!(AudioCapture::start(
            &invalid,
            now_ticks(),
            Box::new(Collect(Arc::new(Mutex::new(Vec::new()))))
        )
        .is_err());
    }

    #[test]
    fn capture_copies_the_full_reported_packet() {
        // A 20 ms packet at 192 kHz must not be limited to a nominal 10 ms endpoint buffer.
        let frames = 3_840;
        let bytes = vec![0x5a; frames as usize * 8];
        // SAFETY: bytes contains the entire reported packet and lives throughout the copy.
        let copied = unsafe { copy_packet_bytes(bytes.as_ptr(), frames, 0, 8) }.unwrap();
        assert_eq!(copied, bytes);
    }

    #[test]
    fn capture_validates_data_and_length_but_allows_silent_null_packets() {
        let null = std::ptr::null();
        // SAFETY: Silent/empty packets do not read data; invalid inputs must fail before reading.
        unsafe {
            assert!(copy_packet_bytes(null, 480, 0, 8).is_err());
            assert!(
                copy_packet_bytes(null, 480, AUDCLNT_BUFFERFLAGS_SILENT.0 as u32, 8)
                    .unwrap()
                    .is_empty()
            );
            assert!(copy_packet_bytes(null, 0, 0, 8).unwrap().is_empty());
            let byte = 0u8;
            assert!(copy_packet_bytes(&byte, 2, 0, usize::MAX).is_err());
            assert!(copy_packet_bytes(&byte, 1, 0, isize::MAX as usize + 1).is_err());
        }
    }

    fn packet(pts: i64, flags: u32, value: f32, frames: u32) -> Packet {
        Packet {
            stream: None,
            bytes: (0..frames * 2).flat_map(|_| value.to_le_bytes()).collect(),
            frames,
            flags,
            pts,
        }
    }

    fn broken_packet(pts: i64) -> Packet {
        Packet {
            stream: None,
            bytes: vec![0; 4],
            frames: 1,
            flags: 0,
            pts,
        }
    }

    #[test]
    fn discontinuity_reanchors_qpc_and_fills_gap_with_silence() {
        let (_, receiver) = mpsc::sync_channel(1);
        let mut source = Source::new(
            Format::new(48_000, 2, 8, Sample::Float(32), 3).unwrap(),
            receiver,
        );
        let origin = 5 * TICKS_PER_SEC;
        let mut timeline = Timeline::new(0);
        source
            .convert(packet(origin, 0, 0.2, 480), &mut timeline, origin)
            .unwrap();
        source
            .convert(
                packet(
                    origin + 300_000,
                    AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY.0 as u32,
                    0.4,
                    480,
                ),
                &mut timeline,
                origin,
            )
            .unwrap();
        assert_eq!(timeline.take(480), vec![[0.2; 2]; 480]);
        assert_eq!(timeline.take(960), vec![[0.0; 2]; 960]);
        assert_eq!(timeline.take(480), vec![[0.4; 2]; 480]);
    }

    #[test]
    fn bad_timestamp_uses_sample_clock_and_dropped_packet_leaves_gap() {
        let (_, receiver) = mpsc::sync_channel(1);
        let mut source = Source::new(
            Format::new(48_000, 2, 8, Sample::Float(32), 3).unwrap(),
            receiver,
        );
        let mut timeline = Timeline::new(0);
        source
            .convert(packet(0, 0, 0.1, 480), &mut timeline, 0)
            .unwrap();
        source
            .convert(
                packet(
                    99_000_000,
                    AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR.0 as u32,
                    0.2,
                    480,
                ),
                &mut timeline,
                0,
            )
            .unwrap();
        source
            .convert(packet(400_000, 0, 0.3, 480), &mut timeline, 0)
            .unwrap();
        assert_eq!(timeline.take(480), vec![[0.1; 2]; 480]);
        assert_eq!(timeline.take(480), vec![[0.2; 2]; 480]);
        assert_eq!(timeline.take(960), vec![[0.0; 2]; 960]);
        assert_eq!(timeline.take(480), vec![[0.3; 2]; 480]);
    }

    #[test]
    fn bad_timestamp_after_silent_gap_uses_qpc_fallback() {
        let (_, receiver) = mpsc::sync_channel(1);
        let mut source = Source::new(
            Format::new(48_000, 2, 8, Sample::Float(32), 3).unwrap(),
            receiver,
        );
        let mut timeline = Timeline::new(0);
        source.convert(packet(0, 0, 0.1, 480), &mut timeline, 0).unwrap();
        // One silent second without packets has already been mixed out.
        timeline.take(48_000);
        source
            .convert(
                packet(TICKS_PER_SEC, AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR.0 as u32, 0.2, 480),
                &mut timeline,
                0,
            )
            .unwrap();
        assert_eq!(timeline.take(480), vec![[0.2; 2]; 480]);
    }

    #[test]
    fn full_capture_queue_drops_without_waiting_and_counts_packets() {
        let (sender, receiver) = mpsc::sync_channel(1);
        let dropped = AtomicU64::new(0);
        assert!(enqueue(&sender, packet(0, 0, 0.0, 480), &dropped));
        for _ in 0..1000 {
            assert!(enqueue(&sender, packet(0, 0, 0.0, 480), &dropped));
        }
        assert_eq!(dropped.load(Ordering::Relaxed), 1000);
        drop(receiver);
        assert!(!enqueue(&sender, packet(0, 0, 0.0, 480), &dropped));
    }

    #[test]
    fn disconnected_source_drains_buffered_audio_and_stops_waiting() {
        let (sender, packets) = mpsc::sync_channel(PACKET_CAPACITY);
        let format = Format::new(48_000, 2, 8, Sample::Float(32), 3).unwrap();
        let mut source = Source::new(format, packets);
        let mut timeline = Timeline::new(0);
        assert!(source.drain(&mut timeline, 0).unwrap());
        sender.send(packet(0, 0, 0.5, 480)).unwrap();
        drop(sender);
        assert!(!source.drain(&mut timeline, 0).unwrap());
        assert_eq!(timeline.take(480), vec![[0.5; 2]; 480]);
    }

    #[test]
    fn microphone_stall_warns_once_and_silent_packets_reset_the_deadline() {
        let (sender, packets) = mpsc::sync_channel(PACKET_CAPACITY);
        let format = Format::new(48_000, 2, 8, Sample::Float(32), 3).unwrap();
        let mut source = Source::new(format, packets);
        let start = source.last_packet;
        assert!(!source.stalled(start + Duration::from_millis(4999)));
        assert!(source.stalled(start + Duration::from_secs(5)));
        assert!(!source.stalled(start + Duration::from_secs(10)));

        let mut silent = packet(0, AUDCLNT_BUFFERFLAGS_SILENT.0 as u32, 0.0, 480);
        silent.bytes.clear();
        sender.send(silent).unwrap();
        let mut timeline = Timeline::new(0);
        assert!(source.drain(&mut timeline, 0).unwrap());
        assert_eq!(timeline.take(480), vec![[0.0; 2]; 480]);
        assert!(!source.stalled(source.last_packet + Duration::from_millis(4999)));
        assert!(source.stalled(source.last_packet + Duration::from_secs(5)));
    }

    #[test]
    fn unopened_microphone_does_not_report_a_stall_until_it_opens() {
        let (_sender, packets) = mpsc::sync_channel(PACKET_CAPACITY);
        let format = Format::new(48_000, 2, 8, Sample::Float(32), 3).unwrap();
        let mut source = Source::new(format, packets);
        source.unavailable.store(true, Ordering::Release);
        let start = source.last_packet;
        assert!(!source.stalled(start + Duration::from_secs(10)));
        source.unavailable.store(false, Ordering::Release);
        let opened = start + Duration::from_secs(10);
        assert!(!source.stalled(opened + Duration::from_millis(4999)));
        assert!(source.stalled(opened + Duration::from_secs(5)));
    }

    #[test]
    fn idle_microphone_warns_but_idle_loopback_does_not() {
        for microphone in [false, true] {
            let (_sender, packets) = mpsc::sync_channel(PACKET_CAPACITY);
            let format = Format::new(48_000, 2, 8, Sample::Float(32), 3).unwrap();
            let mut source = Source::new(format, packets);
            source.last_packet = Instant::now() - Duration::from_secs(6);
            let (system, mic) = if microphone {
                (None, Some(source))
            } else {
                (Some(source), None)
            };
            let (warnings, observed) = mpsc::sync_channel(32);
            let stop = Arc::new(AtomicBool::new(false));
            let worker_stop = stop.clone();
            let blocks = Arc::new(Mutex::new(Vec::new()));
            let worker = thread::spawn(move || {
                mix_loop(
                    system,
                    mic,
                    now_ticks(),
                    &AudioConfig::default(),
                    &worker_stop,
                    Box::new(Collect(blocks)),
                    warnings,
                );
            });
            let warning = observed.recv_timeout(Duration::from_secs(1));
            stop.store(true, Ordering::Release);
            worker.join().unwrap();
            if microphone {
                let warning = warning.unwrap();
                assert_eq!(warning.code, "audio_capture_stalled");
                assert!(warning.message.contains("Microphone"));
            } else {
                assert!(warning.is_err());
            }
            assert!(observed.try_recv().is_err());
        }
    }

    #[test]
    fn absent_loopback_and_late_microphone_produce_timed_silence() {
        let (_, packets) = mpsc::sync_channel(1);
        let format = Format::new(48_000, 2, 8, Sample::Float(32), 3).unwrap();
        let source = Source::new(format, packets);
        let system = Timeline::new(0);
        let microphone = Timeline::new(0);
        assert!(!system.ready(480, 1919, 1440));
        assert!(system.ready(480, 1920, 1440));
        assert!(!microphone.ready(480, 10_079, 9600));
        assert!(microphone.ready(480, 10_080, 9600));
        assert!(source.anchor.is_none());
    }

    #[test]
    fn runtime_source_loss_warning_names_the_failed_source() {
        let error = anyhow::anyhow!("WASAPI GetBuffer failed");
        let system = source_lost_warning(false, &error);
        assert_eq!(system.code, "audio_source_lost");
        assert!(system.message.contains("System audio"));
        assert!(system.message.contains("continuing to record video"));
        assert!(source_lost_warning(true, &error)
            .message
            .contains("Microphone"));
        let missing = anyhow::anyhow!("audio_device_missing: Specified audio device not found");
        assert_eq!(source_lost_warning(true, &missing).code, "audio_device_missing");
    }

    #[test]
    fn inactive_selected_device_is_reported_missing_not_lost() {
        assert_eq!(inactive_device_error(DEVICE_STATE_ACTIVE), None);
        for state in [DEVICE_STATE_DISABLED, DEVICE_STATE_UNPLUGGED, DEVICE_STATE_NOTPRESENT] {
            let error = anyhow::anyhow!(inactive_device_error(state).unwrap());
            assert_eq!(source_lost_warning(false, &error).code, "audio_device_missing");
        }
        assert!(inactive_device_error(DEVICE_STATE_UNPLUGGED)
            .unwrap()
            .contains("unplugged"));
    }

    struct Collect(Arc<Mutex<Vec<Vec<f32>>>>);

    impl AudioSink for Collect {
        fn on_audio(&mut self, interleaved: &[f32], _pts: i64) {
            self.0.lock().unwrap().push(interleaved.to_vec());
        }
    }

    #[test]
    fn source_loss_keeps_emitting_silence_until_the_session_stops() {
        let (sender, packets) = mpsc::sync_channel(PACKET_CAPACITY);
        let format = Format::new(48_000, 2, 8, Sample::Float(32), 3).unwrap();
        let source = Source::new(format, packets);
        let origin = now_ticks();
        // Cover startup scheduling delay; once these packets are consumed the producer is gone.
        for slot in 0..10 {
            let pts = origin + slot * TICKS_PER_SEC / 100;
            sender.send(packet(pts, 0, 0.25, 480)).unwrap();
        }
        drop(sender);

        let stop = Arc::new(AtomicBool::new(false));
        let worker_stop = stop.clone();
        let blocks = Arc::new(Mutex::new(Vec::new()));
        let worker_blocks = blocks.clone();
        let (warnings, observed) = mpsc::sync_channel(32);
        let worker = thread::spawn(move || {
            mix_loop(
                Some(source),
                None,
                origin,
                &AudioConfig::default(),
                &worker_stop,
                Box::new(Collect(worker_blocks)),
                warnings,
            );
        });
        thread::sleep(Duration::from_millis(250));
        stop.store(true, Ordering::Release);
        worker.join().unwrap();

        let blocks = blocks.lock().unwrap();
        assert!(blocks.len() >= 4, "expected continued mixing, got {}", blocks.len());
        assert!(
            blocks.iter().any(|block| block.iter().any(|sample| *sample != 0.0)),
            "the packet received before the loss must still be audible"
        );
        assert!(
            blocks.last().unwrap().iter().all(|sample| *sample == 0.0),
            "the mixer must fill the lost source with silence"
        );
        assert!(
            observed.try_recv().is_err(),
            "normal sender teardown is not an audio failure"
        );
    }

    #[test]
    fn queued_startup_audio_is_not_clipped_when_mixing_starts_late() {
        let (sender, packets) = mpsc::sync_channel(PACKET_CAPACITY);
        let format = Format::new(48_000, 2, 8, Sample::Float(32), 3).unwrap();
        let origin = now_ticks() - TICKS_PER_SEC * 2 / 5;
        sender
            .send(packet(origin + TICKS_PER_SEC / 5, 0, 0.25, 480))
            .unwrap();
        drop(sender);

        let stop = AtomicBool::new(true);
        let blocks = Arc::new(Mutex::new(Vec::new()));
        let (warnings, _observed) = mpsc::sync_channel(32);
        mix_loop(
            Some(Source::new(format, packets)),
            None,
            origin,
            &AudioConfig::default(),
            &stop,
            Box::new(Collect(blocks.clone())),
            warnings,
        );

        assert!(blocks.lock().unwrap().iter().any(|block| {
            block.iter().any(|sample| (*sample - 0.25).abs() < 1e-6)
        }));
    }

    #[test]
    fn one_lost_source_keeps_the_other_source_audible() {
        let format = Format::new(48_000, 2, 8, Sample::Float(32), 3).unwrap();
        let (system_sender, system_packets) = mpsc::sync_channel(PACKET_CAPACITY);
        let (mic_sender, mic_packets) = mpsc::sync_channel(PACKET_CAPACITY);
        let origin = now_ticks();
        system_sender
            .send(packet(origin, 0, 0.25, 480))
            .unwrap();
        system_sender
            .send(broken_packet(origin + TICKS_PER_SEC / 100))
            .unwrap();
        drop(system_sender);
        // Keep the microphone alive long enough to prove it still reaches the mixer after the system source dies.
        for slot in 0..20 {
            let pts = origin + slot * TICKS_PER_SEC / 100;
            mic_sender
                .send(packet(pts, 0, 0.5, 480))
                .unwrap();
        }
        drop(mic_sender);

        let stop = Arc::new(AtomicBool::new(false));
        let worker_stop = stop.clone();
        let blocks = Arc::new(Mutex::new(Vec::new()));
        let worker_blocks = blocks.clone();
        let (warnings, observed) = mpsc::sync_channel(32);
        let worker = thread::spawn(move || {
            mix_loop(
                Some(Source::new(format.clone(), system_packets)),
                Some(Source::new(format, mic_packets)),
                origin,
                &AudioConfig::default(),
                &worker_stop,
                Box::new(Collect(worker_blocks)),
                warnings,
            );
        });
        thread::sleep(Duration::from_millis(300));
        stop.store(true, Ordering::Release);
        worker.join().unwrap();

        let warnings: Vec<_> = observed.try_iter().collect();
        assert_eq!(warnings.len(), 1, "only the broken system source must warn");
        assert_eq!(warnings[0].code, "audio_source_lost");
        assert!(warnings[0].message.contains("System audio"));

        let blocks = blocks.lock().unwrap();
        assert!(
            blocks.len() >= 10,
            "expected the microphone to keep mixing, got {} blocks",
            blocks.len()
        );
        assert!(
            blocks
                .iter()
                .any(|block| block.iter().any(|sample| (*sample - 0.5).abs() < 1e-6)),
            "the surviving microphone source must remain audible"
        );
        assert!(
            blocks.last().unwrap().iter().all(|sample| *sample == 0.0),
            "after its buffer is exhausted the lost source must be filled with silence"
        );
    }

    #[test]
    fn both_lost_sources_keep_emitting_silence_until_stop() {
        let format = Format::new(48_000, 2, 8, Sample::Float(32), 3).unwrap();
        let (system_sender, system_packets) = mpsc::sync_channel(PACKET_CAPACITY);
        let (mic_sender, mic_packets) = mpsc::sync_channel(PACKET_CAPACITY);
        let origin = now_ticks();
        system_sender.send(broken_packet(origin)).unwrap();
        drop(system_sender);
        mic_sender.send(broken_packet(origin)).unwrap();
        drop(mic_sender);

        let stop = Arc::new(AtomicBool::new(false));
        let worker_stop = stop.clone();
        let blocks = Arc::new(Mutex::new(Vec::new()));
        let worker_blocks = blocks.clone();
        let (warnings, observed) = mpsc::sync_channel(32);
        let worker = thread::spawn(move || {
            mix_loop(
                Some(Source::new(format.clone(), system_packets)),
                Some(Source::new(format, mic_packets)),
                origin,
                &AudioConfig::default(),
                &worker_stop,
                Box::new(Collect(worker_blocks)),
                warnings,
            );
        });
        thread::sleep(Duration::from_millis(250));
        stop.store(true, Ordering::Release);
        worker.join().unwrap();

        let warnings: Vec<_> = observed.try_iter().collect();
        assert_eq!(warnings.len(), 2);
        assert!(warnings.iter().all(|warning| warning.code == "audio_source_lost"));
        assert!(warnings.iter().any(|warning| warning.message.contains("System audio")));
        assert!(warnings.iter().any(|warning| warning.message.contains("Microphone")));

        let blocks = blocks.lock().unwrap();
        assert!(
            blocks.len() >= 10,
            "the mixer must keep advancing after every source is lost, got {} blocks",
            blocks.len()
        );
        assert!(blocks.iter().all(|block| block.iter().all(|sample| *sample == 0.0)));
    }
}
