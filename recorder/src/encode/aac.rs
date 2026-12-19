//! Packs 48 kHz interleaved samples into 1024-sample AAC frames using a FIFO; fills gaps with silence and removes overlaps.
use std::{ffi::c_void, ptr};

use anyhow::{ensure, Result};

use crate::types::{AUDIO_RATE, AUDIO_SOURCE_GRACE_FRAMES};

use super::{
    ffi::*,
    ffmpeg::{check, Encoder, Frame, Packet, AUDIO_BASE},
};

// Fills at most five seconds of silence per call; rejects invalid time bases to bound encoded packet accumulation.
const MAX_SILENCE_SAMPLES: i64 = 5 * 48_000;
// Timestamp jumps after sleep or suspend are valid; they are filled in 0.5 s batches. Larger values mean a corrupt clock.
const MAX_PREPARE_GAP_SAMPLES: i64 = 24 * 3600 * 48_000;

pub(super) struct Audio {
    pub encoder: Encoder,
    fifo: *mut AVAudioFifo,
    written: i64,
    encoded: i64,
}
// SAFETY: Exclusive ownership of the FIFO and encoder is transferred to the encoding thread together.
unsafe impl Send for Audio {}
impl Audio {
    pub fn new() -> Result<Self> {
        let encoder = Encoder::allocate(c"aac")?;
        // SAFETY: The context is exclusively owned and unopened; FFmpeg initializes the channel layout.
        unsafe {
            (*encoder.0).sample_rate = 48_000;
            (*encoder.0).sample_fmt = AV_SAMPLE_FMT_FLTP;
            (*encoder.0).bit_rate = 192_000;
            (*encoder.0).time_base = AUDIO_BASE;
            (*encoder.0).flags |= AV_CODEC_FLAG_GLOBAL_HEADER as i32;
            av_channel_layout_default(&mut (*encoder.0).ch_layout, 2);
        }
        encoder.open()?;
        // SAFETY: Interleaved FLT, two channels, and an initial 1024 samples; the FIFO grows as needed.
        let fifo = unsafe { av_audio_fifo_alloc(AV_SAMPLE_FMT_FLT, 2, 1024) };
        ensure!(!fifo.is_null(), "Failed to allocate audio FIFO");
        Ok(Self {
            encoder,
            fifo,
            written: 0,
            encoded: 0,
        })
    }
    pub fn push(&mut self, samples: &[f32], pts: i64) -> Result<Vec<Packet>> {
        let target = ((pts as i128 * 48_000 + 5_000_000) / 10_000_000) as i64;
        let mut packets = self.advance(target.max(0))?;
        let skip = (self.written - target).max(0).min(samples.len() as i64 / 2) as usize;
        for chunk in samples[skip * 2..].chunks(2048) {
            self.write(chunk)?;
            packets.extend(self.drain()?);
        }
        Ok(packets)
    }
    /// Fill a long capture gap in half-second batches so video and muxing can make progress.
    pub fn prepare(&mut self, pts: i64) -> Result<(Vec<Packet>, bool)> {
        let target = ((i128::from(pts) * 48_000 + 5_000_000) / 10_000_000).max(0) as i64;
        ensure!(
            target.saturating_sub(self.written) <= MAX_PREPARE_GAP_SAMPLES,
            "Audio timestamp gap exceeds 24 hours; refusing an invalid recording clock"
        );
        let packets = self.advance(target.min(self.written + 24_000))?;
        Ok((packets, self.written >= target))
    }
    /// Fill silence behind the video in the same bounded batches as `prepare`; call again until it reports ready.
    /// `queued_pts` is the next real audio block, which silence must never replace.
    pub fn catch_up(
        &mut self,
        video_pts: i64,
        queued_pts: Option<i64>,
    ) -> Result<(Vec<Packet>, bool)> {
        // Leave the mixer's source wait plus 100 ms for its block and thread scheduling.
        let delay = AUDIO_SOURCE_GRACE_FRAMES + i64::from(AUDIO_RATE / 10);
        let target = video_pts - delay * 10_000_000 / i64::from(AUDIO_RATE);
        self.prepare(queued_pts.map_or(target, |pts| target.min(pts)))
    }
    pub fn advance(&mut self, target: i64) -> Result<Vec<Packet>> {
        ensure!(
            target.saturating_sub(self.written) <= MAX_SILENCE_SAMPLES,
            "Audio timestamp gap exceeds five seconds; target_samples={target} written_samples={} encoded_samples={} gap_samples={}; stop encoding to limit memory usage",
            self.written, self.encoded, target.saturating_sub(self.written)
        );
        let silence = [0f32; 2048];
        let mut packets = Vec::new();
        while self.written < target {
            let count = (target - self.written).min(1024) as usize;
            self.write(&silence[..count * 2])?;
            packets.extend(self.drain()?);
        }
        Ok(packets)
    }
    fn write(&mut self, samples: &[f32]) -> Result<()> {
        let plane = samples.as_ptr() as *mut c_void;
        let count = (samples.len() / 2) as i32;
        // SAFETY: FLT is single-plane interleaved data with count * 2 samples; the function only reads the data.
        let result = unsafe { av_audio_fifo_write(self.fifo, &plane, count) };
        check(result, "Write audio FIFO")?;
        ensure!(result == count, "Incomplete write to audio FIFO");
        self.written += i64::from(count);
        Ok(())
    }
    fn drain(&mut self) -> Result<Vec<Packet>> {
        let mut packets = Vec::new();
        // SAFETY: The FIFO is valid and exclusively owned by this thread.
        while unsafe { av_audio_fifo_size(self.fifo) } >= 1024 {
            let frame = Frame::new()?;
            let mut samples = [0f32; 2048];
            let plane = samples.as_mut_ptr().cast();
            // SAFETY: The frame is allocated and the output buffer holds 1024 stereo samples; each allocated FLTP plane has 1024 f32 values.
            unsafe {
                (*frame.0).nb_samples = 1024;
                (*frame.0).format = AV_SAMPLE_FMT_FLTP;
                (*frame.0).sample_rate = 48_000;
                (*frame.0).pts = self.encoded;
                av_channel_layout_default(&mut (*frame.0).ch_layout, 2);
                check(av_frame_get_buffer(frame.0, 0), "Allocate AAC frame")?;
                ensure!(
                    av_audio_fifo_read(self.fifo, &plane, 1024) == 1024,
                    "Audio FIFO read was incomplete"
                );
                for channel in 0..2 {
                    let out = std::slice::from_raw_parts_mut(
                        (*frame.0).data[channel].cast::<f32>(),
                        1024,
                    );
                    for (i, value) in out.iter_mut().enumerate() {
                        *value = samples[i * 2 + channel];
                    }
                }
            }
            self.encoded += 1024;
            packets.extend(self.encoder.send(Some(&frame))?);
        }
        Ok(packets)
    }
    pub fn finish(&mut self, end_ticks: i64) -> Result<Vec<Packet>> {
        let end = ((end_ticks as i128 * 48_000) / 10_000_000) as i64;
        let mut packets = self.advance(end)?;
        // SAFETY: The FIFO is valid and exclusively owned by this thread.
        let remaining = unsafe { av_audio_fifo_size(self.fifo) };
        if remaining > 0 {
            self.write(&vec![0.; (1024 - remaining) as usize * 2])?;
            packets.extend(self.drain()?);
        }
        packets.extend(self.encoder.send(None)?);
        Ok(packets)
    }
}
impl Drop for Audio {
    fn drop(&mut self) {
        // SAFETY: This object exclusively owns and releases the FIFO once; Drop manages the encoder.
        unsafe {
            av_audio_fifo_free(self.fifo);
        }
        self.fifo = ptr::null_mut();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mixer_source_wait_does_not_replace_real_audio_with_silence() {
        let mut audio = Audio::new().unwrap();
        let block_frames = i64::from(AUDIO_RATE / 100);
        let mixer_delay =
            (AUDIO_SOURCE_GRACE_FRAMES + block_frames) * 10_000_000 / i64::from(AUDIO_RATE);
        for block in 0..100 {
            let pts = block * 100_000;
            audio.catch_up(pts + mixer_delay + 300_000, None).unwrap();
            audio.push(&[0.5; 960], pts).unwrap();
            assert_eq!(audio.written, (block + 1) * block_frames);
        }
        audio.finish(10_000_000).unwrap();
    }

    #[test]
    fn missing_audio_still_catches_up_after_the_mixer_deadline() {
        let mut audio = Audio::new().unwrap();
        assert!(!audio.catch_up(5_000_000, None).unwrap().0.is_empty());
        assert_eq!(audio.written, 9_600);
        audio.push(&[0.5; 960], 2_000_000).unwrap();
        assert_eq!(audio.written, 10_080);
        audio.finish(5_000_000).unwrap();
    }

    #[test]
    fn catch_up_never_replaces_the_next_queued_block() {
        let mut audio = Audio::new().unwrap();
        while !audio.catch_up(100_000_000, Some(20_000_000)).unwrap().1 {}
        assert_eq!(audio.written, 2 * 48_000);
        // A gap above the single-call silence limit is filled in batches instead of failing the recording.
        while !audio.catch_up(100_000_000, None).unwrap().1 {}
        assert_eq!(audio.written, 10 * 48_000 - 14_400);
        audio.finish(100_000_000).unwrap();
    }

    #[test]
    fn long_gap_is_filled_in_bounded_batches_without_losing_recovered_samples() {
        let mut audio = Audio::new().unwrap();
        let mut done = false;
        for _ in 0..14 {
            let before = audio.written;
            let (packets, ready) = audio.prepare(70_000_000).unwrap();
            assert!(packets.len() <= 25);
            assert!(audio.written - before <= 24_000);
            done = ready;
        }
        assert!(done);
        assert_eq!(audio.written, 7 * 48_000);
        audio.push(&[0.5; 960], 70_000_000).unwrap();
        assert_eq!(audio.written, 7 * 48_000 + 480);
        assert!(audio.prepare(i64::MAX).is_err());
        // A 24 hour gap is accepted but still only fills one half-second batch per call.
        let before = audio.written;
        let (_, ready) = audio.prepare(24 * 3600 * 10_000_000).unwrap();
        assert!(!ready && audio.written - before <= 24_000);
        assert!(audio.prepare(25 * 3600 * 10_000_000).is_err());
        audio.finish(71_000_000).unwrap();
    }

    #[test]
    fn excessive_silence_is_rejected_without_advancing() {
        let mut audio = Audio::new().unwrap();
        assert!(audio.push(&[0.; 2048], i64::MAX).is_err());
        let error = audio
            .advance(MAX_SILENCE_SAMPLES + 1)
            .err()
            .unwrap()
            .to_string();
        assert!(error.contains(
            "target_samples=240001 written_samples=0 encoded_samples=0 gap_samples=240001"
        ));
        assert!(audio.finish(i64::MAX).is_err());
        assert_eq!(audio.written, 0);
        assert_eq!(audio.encoded, 0);
    }

    #[test]
    fn silence_limit_is_inclusive_and_relative_to_written_samples() {
        let mut audio = Audio::new().unwrap();
        for target in [MAX_SILENCE_SAMPLES, 2 * MAX_SILENCE_SAMPLES] {
            let packets = audio.advance(target).unwrap();
            assert!(!packets.is_empty());
            assert_eq!(audio.written, target);
        }
        assert!(audio
            .advance(audio.written + MAX_SILENCE_SAMPLES + 1)
            .is_err());
        audio.finish(100_000_000).unwrap();
    }
}
