import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process'
import { checkExecutable } from '../child-spawn'
import { removeTempFile, retryOnLock } from '../atomic-write'
import { gameMetadataArgs, segmentChunks, segmentPaths, type IndexEntry, type SessionSnapshot } from './finalize'

const APPEND_FILE = 'append.mp4'
/** Each step copies at most about a minute of footage; a stuck ffmpeg must not hold up finalization. */
const STALL_MS = 60_000

interface MatchCopy {
  index: number
  sequences: number[]
  proc: ChildProcessWithoutNullStreams
  exited: Promise<boolean>
}

/**
 * Copies the running match into one MP4 while it is recorded, so publishing it only has to write the MP4 index instead of
 * the whole match again. The segments stay the source of truth: on any failure or mismatch the copy is dropped and the
 * caller joins the segments as usual, and recovery never reads a copy left by a crash.
 * Callers must serialize these operations.
 */
export class MatchAppender {
  private copy: MatchCopy | null = null
  private broken = false
  private readonly file: string

  constructor(dir: string, private ffmpeg: string, private log: (message: string) => void = () => {}) {
    this.file = path.join(dir, APPEND_FILE)
  }

  /** Bring the copy of match `index` up to `entries`. A later match waits until the earlier one is published. */
  async advance(index: number, entries: readonly IndexEntry[], config: SessionSnapshot): Promise<void> {
    if (this.broken || !entries.length || (this.copy && this.copy.index !== index)) return
    if (this.copy && !this.isPrefix(entries)) return this.discard()
    try {
      this.copy ??= this.open(index, config)
      await this.guard(this.copy, this.append(this.copy, entries))
    } catch (error) { await this.fail(index, error) }
  }

  /** Complete the copy of exactly `entries` and move it to `part`; false means the caller has to join the segments. */
  async finish(index: number, entries: readonly IndexEntry[], part: string): Promise<boolean> {
    if (this.copy?.index !== index) return false
    if (!this.isPrefix(entries)) {
      this.log(`match ${index + 1} copy does not fit the final range, joining segments`)
      await this.discard()
      return false
    }
    const copy = this.copy
    try {
      await this.guard(copy, this.append(copy, entries))
      copy.proc.stdin.end()
      if (!await this.guard(copy, copy.exited)) throw new Error('ffmpeg failed')
      this.copy = null
      await retryOnLock(() => fs.promises.rename(this.file, part))
      this.log(`match ${index + 1} published from its running copy`)
      return true
    } catch (error) {
      await this.fail(index, error)
      return false
    }
  }

  async discard(): Promise<void> {
    const copy = this.copy
    this.copy = null
    if (!copy) return
    copy.proc.kill()
    await copy.exited
    await removeTempFile(this.file)
  }

  /** Killing ffmpeg makes the pending write or exit settle, so the caller falls back to the segments. */
  private guard<T>(copy: MatchCopy, step: Promise<T>): Promise<T> {
    const timer = setTimeout(() => copy.proc.kill(), STALL_MS)
    return step.finally(() => clearTimeout(timer))
  }

  private isPrefix(entries: readonly IndexEntry[]): boolean {
    return this.copy!.sequences.every((seq, i) => entries[i]?.seq === seq)
  }

  private async append(copy: MatchCopy, entries: readonly IndexEntry[]): Promise<void> {
    const added = entries.slice(copy.sequences.length)
    if (!added.length) return
    // The first path is init.mp4, which only the start of the stream needs.
    const files = segmentPaths(path.dirname(this.file), added).slice(copy.sequences.length ? 1 : 0)
    // pipeline() with `end: false` leaves its listeners on stdin at every call; a write callback always fires, even if ffmpeg exits.
    for await (const chunk of segmentChunks(files)) {
      await new Promise<void>((resolve, reject) => copy.proc.stdin.write(chunk, (error) => error ? reject(error) : resolve()))
    }
    copy.sequences.push(...added.map((entry) => entry.seq))
  }

  private open(index: number, config: SessionSnapshot): MatchCopy {
    checkExecutable(this.ffmpeg)
    // Fragmented output has no edit list by default, which would drop the offset between the first audio and video frames.
    const proc = spawn(this.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'mp4', '-i', 'pipe:0', '-map', '0', '-c', 'copy',
      '-use_editlist', '1', ...gameMetadataArgs(config, '+hybrid_fragmented'), this.file], { windowsHide: true, stdio: 'pipe' })
    const exited = new Promise<boolean>((resolve) => {
      proc.once('error', () => resolve(false))
      proc.once('close', (code) => resolve(code === 0))
    })
    proc.once('spawn', () => {
      try { os.setPriority(proc.pid!, os.constants.priority.PRIORITY_BELOW_NORMAL) } catch { /* It may have exited already. */ }
    })
    proc.stdout.resume()
    proc.stderr.resume()
    // An exit between two appends surfaces on the next write; without a listener the pipe error would crash the app.
    proc.stdin.on('error', () => {})
    return { index, sequences: [], proc, exited }
  }

  /** One failure (full disk, blocked ffmpeg) is likely to repeat, so the rest of the session joins segments instead. */
  private async fail(index: number, error: unknown): Promise<void> {
    this.broken = true
    this.log(`match ${index + 1} copy failed, joining segments: ${String(error)}`)
    await this.discard()
    // finish() lets go of the copy before moving it, so a failed move leaves the file behind.
    await removeTempFile(this.file)
  }
}
