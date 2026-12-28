import { useCallback, useEffect, useRef, useState } from 'react'
import type { LiveSegment } from '../../shared/recording'
import { covers, LIVE_EDGE_OFFSET, LiveBuffer, RETAIN_SEC, type SourceBufferLike } from './liveBuffer'

export type PlayerError = { kind: 'unsupported'; mime: string } | { kind: 'load'; message: string } | null

export interface LivePlayer {
  videoRef: React.RefObject<HTMLVideoElement>
  current: number
  playing: boolean
  error: PlayerError
  seek: (t: number) => void
  togglePlay: () => void
  jumpLive: () => void
  addSegment: (segment: LiveSegment) => void
}

interface PlayerInput {
  sessionId: string | null
  mime: string | null
  segments: LiveSegment[]
  /** Playable range (the start of the retained range through the end of the recording). */
  bounds: () => { start: number; end: number }
}

/** Chromium stalls a few frames short of the buffered end (5.96 of 6.0 observed), so look this far past the playhead. */
const GAP_LOOKAHEAD_SEC = 0.5
/** Land one segment inside the retention window so its advancing edge does not release the playhead again. */
const RETAIN_MARGIN_SEC = 2

/**
 * MediaSource playback: create SourceBuffer and LiveBuffer on sourceopen; on open, seek near the live edge and autoplay.
 * Time updates drive segment fetches; recheck the buffer when seeking or paused.
 */
export function useLivePlayer({ sessionId, mime, segments, bounds }: PlayerInput): LivePlayer {
  const videoRef = useRef<HTMLVideoElement>(null)
  const bufferRef = useRef<LiveBuffer | null>(null)
  const segmentsRef = useRef(segments)
  segmentsRef.current = segments
  const boundsRef = useRef(bounds)
  boundsRef.current = bounds
  /** Keep the requested time while its segments load, independent of the old playhead. */
  const startRef = useRef<number | null>(null)
  const applySeekRef = useRef<(() => void) | null>(null)
  const [current, setCurrent] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [error, setError] = useState<PlayerError>(null)

  const seekTarget = useCallback((t: number): number => {
    const { start, end } = boundsRef.current()
    const target = Math.min(Math.max(t, start), Math.max(start, end - 0.1))
    let nearest = target
    let distance = Infinity
    for (const segment of segmentsRef.current) {
      const from = Math.max(start, segment.pts)
      const to = Math.min(end, segment.pts + segment.dur)
      if (to <= from) continue
      if (from <= target && target < to) return target
      // Land at the start of the closer segment: a preceding segment's last frame would skip forward again at once.
      const delta = Math.abs((target < from ? from : to) - target)
      if (delta < distance) { nearest = from; distance = delta }
    }
    return nearest
  }, [])

  const seek = useCallback((t: number): void => {
    const target = seekTarget(t)
    const video = videoRef.current
    setCurrent(target)
    if (!video) return
    startRef.current = target
    applySeekRef.current?.()
    bufferRef.current?.revalidate()
  }, [seekTarget])

  /** The media element cannot leave released footage (pruned lobby, aged out) by itself: continue at retained footage. */
  const skipReleased = useCallback((): void => {
    const video = videoRef.current
    // HAVE_FUTURE_DATA or better means buffered footage is still playing.
    if (!video || video.paused || video.readyState >= 3 || startRef.current !== null) return
    const t = video.currentTime
    // Aged-out segments stay listed after their buffer is removed, for example under a long pause.
    const aged = boundsRef.current().end - RETAIN_SEC
    if (t < aged) { seek(aged + RETAIN_MARGIN_SEC); return }
    const ahead = t + GAP_LOOKAHEAD_SEC
    if (segmentsRef.current.some(s => s.pts <= ahead && ahead < s.pts + s.dur)) return
    const next = segmentsRef.current.find(s => s.pts > t)
    if (next) seek(next.pts)
  }, [seek])

  useEffect(() => {
    const video = videoRef.current
    const api = window.api?.recording
    if (!video || !sessionId || !mime || !api?.readInit || !api.readSegment) return
    if (typeof MediaSource === 'undefined' || !MediaSource.isTypeSupported(mime)) {
      setError({ kind: 'unsupported', mime })
      return
    }
    const readInit = api.readInit
    const readSegment = api.readSegment
    setError(null)
    startRef.current = seekTarget(boundsRef.current().end - LIVE_EDGE_OFFSET)
    const ms = new MediaSource()
    const url = URL.createObjectURL(ms)
    let buffer: LiveBuffer | null = null
    let sb: SourceBuffer | null = null
    let autoplay = true
    const applySeek = (): void => {
      const target = startRef.current
      if (target === null || video.readyState === 0 || !sb || !covers(sb.buffered, target)) return
      startRef.current = null
      video.currentTime = target
      setCurrent(target)
      if (autoplay) {
        autoplay = false
        void video.play().catch(() => undefined)
      }
    }
    applySeekRef.current = applySeek
    const onOpen = (): void => {
      URL.revokeObjectURL(url)
      try { sb = ms.addSourceBuffer(mime) }
      catch {
        setError({ kind: 'unsupported', mime })
        return
      }
      buffer = new LiveBuffer({
        sourceBuffer: sb as unknown as SourceBufferLike,
        fetchInit: () => readInit(sessionId),
        fetchSegment: (seq) => readSegment(sessionId, seq),
        currentTime: () => startRef.current ?? video.currentTime,
        setDuration: (seconds) => {
          if (ms.readyState !== 'open' || !sb || sb.updating || !(seconds > 0)) return
          if (Number.isNaN(ms.duration) || ms.duration < seconds) {
            try { ms.duration = seconds } catch { /* Another operation is in progress; retry next time. */ }
          }
        },
        onError: (err) => setError({ kind: 'load', message: err instanceof Error ? err.message : String(err) }),
        onBuffered: applySeek
      })
      bufferRef.current = buffer
      buffer.setSegments(segmentsRef.current)
    }
    const onMeta = (): void => {
      applySeek()
    }
    const onTime = (): void => {
      setCurrent(startRef.current ?? video.currentTime)
      bufferRef.current?.pump()
    }
    const onSeek = (): void => {
      setCurrent(startRef.current ?? video.currentTime)
      bufferRef.current?.revalidate()
    }
    const onWaiting = (): void => {
      onSeek()
      skipReleased()
    }
    const onPlay = (): void => setPlaying(true)
    const onPause = (): void => setPlaying(false)
    ms.addEventListener('sourceopen', onOpen, { once: true })
    video.addEventListener('loadedmetadata', onMeta)
    video.addEventListener('timeupdate', onTime)
    video.addEventListener('seeking', onSeek)
    video.addEventListener('waiting', onWaiting)
    video.addEventListener('play', onPlay)
    video.addEventListener('pause', onPause)
    video.src = url
    return () => {
      ms.removeEventListener('sourceopen', onOpen)
      video.removeEventListener('loadedmetadata', onMeta)
      video.removeEventListener('timeupdate', onTime)
      video.removeEventListener('seeking', onSeek)
      video.removeEventListener('waiting', onWaiting)
      video.removeEventListener('play', onPlay)
      video.removeEventListener('pause', onPause)
      buffer?.dispose()
      bufferRef.current = null
      applySeekRef.current = null
      URL.revokeObjectURL(url)
      video.removeAttribute('src')
      video.load()
      // load() pauses without a pause event, and the listener is gone; the next source starts paused.
      setPlaying(false)
    }
  }, [sessionId, mime, seekTarget, skipReleased])

  const togglePlay = useCallback((): void => {
    const video = videoRef.current
    if (!video) return
    if (video.paused) void video.play().catch(() => undefined)
    else video.pause()
  }, [])

  const jumpLive = useCallback((): void => {
    seek(boundsRef.current().end - LIVE_EDGE_OFFSET)
    const video = videoRef.current
    if (video?.paused) void video.play().catch(() => undefined)
  }, [seek])

  const previousSegments = useRef(segments)
  useEffect(() => {
    const available = new Set(segments.map(s => s.seq))
    if (previousSegments.current.some(s => !available.has(s.seq))) {
      setError(error => error?.kind === 'load' ? null : error)
    }
    previousSegments.current = segments
    if (startRef.current !== null) {
      const target = seekTarget(startRef.current)
      if (target !== startRef.current) {
        startRef.current = target
        setCurrent(target)
        applySeekRef.current?.()
      }
    }
    bufferRef.current?.setSegments(segments)
    // Pruning can open a gap after playback already stalled, and `waiting` does not fire again.
    skipReleased()
  }, [segments, seekTarget, skipReleased])

  const addSegment = useCallback((segment: LiveSegment): void => { bufferRef.current?.addSegment(segment) }, [])

  return { videoRef, current, playing, error, seek, togglePlay, jumpLive, addSegment }
}
