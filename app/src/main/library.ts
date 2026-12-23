import fs from 'fs'
import path from 'path'
import { isDeepStrictEqual } from 'util'
import chokidar, { FSWatcher } from 'chokidar'
import type { EventCounts } from '../shared/types'
import type { GameId } from '../shared/games'
import { isSafeLocalVideoPath } from './safe-path'
import { isMissingError, retryOnLockSync, writeFileAtomicSync } from './atomic-write'

export type LibraryStatus = 'pending' | 'analyzing' | 'done' | 'error'

export interface LibraryEntry {
  path: string
  /** Only recordings added by the recording pipeline own their source file. Missing means legacy/unknown. */
  source?: 'recording' | 'external'
  addedAt: number
  favorite: boolean
  status: LibraryStatus
  progress: number
  error?: string
  /** Machine-readable failure reason: unknown_game means the user has to choose the game (sets `game`). */
  errorCode?: 'unknown_game'
  counts?: EventCounts
  /** Absent for entries analyzed before multi-game support (Apex). */
  game?: GameId
  durationSec?: number
  thumb?: string
  /** Number of highlight clips available with default parameters (Task 11 lazy write, used by card badges and the "has highlights" filter). */
  hl?: number
  /** Video codec (written after analysis, used by the card's proxy suggestion badge). */
  codec?: string
  /** Analysis start time recorded by main (epoch ms; set only while analyzing, used for ETA = now - analyzingSince). */
  analyzingSince?: number
}

export interface RemoveOptions {
  /**
   * Also delete the source file of entries that do not own it (imported or legacy entries).
   * Recordings always delete their source file, regardless of this flag.
   */
  deleteSource?: boolean
}

export const SUPPORTED_EXTS = new Set(['.mp4', '.mkv', '.mov', '.webm'])

const SKIPPED_FOLDERS = new Set(['.sessions', '$recycle.bin', 'system volume information'])

export const isSkippedFolder = (name: string): boolean => SKIPPED_FOLDERS.has(name.toLowerCase())

/** Folder imports and watchers skip recorder work folders, deleted files and unfinished `.part`/`.partial` outputs. */
export function isImportableVideo(p: string): boolean {
  return !p.split(/[\\/]/).some(isSkippedFolder) &&
    !/\.(?:part|partial)\.[^.\/]+$/i.test(p) &&
    SUPPORTED_EXTS.has(path.extname(p).toLowerCase())
}

export function normalizePath(p: string): string {
  return path.resolve(p).toLowerCase().replace(/\\/g, '/')
}

function resetStale(entry: LibraryEntry): void {
  entry.status = 'pending'
  entry.progress = 0
  delete entry.analyzingSince
}

/** Combine a stored entry with one for the same video that was added while the library file was unavailable. */
function mergeEntry(stored: LibraryEntry, added: LibraryEntry): LibraryEntry {
  const merged = stored.status === 'done' && added.status === 'pending' ? { ...stored } : { ...stored, ...added }
  return {
    ...merged,
    addedAt: stored.addedAt,
    favorite: stored.favorite || added.favorite,
    source: stored.source === 'recording' ? stored.source : added.source
  }
}

/** Retry interval while library.json exists but cannot be read. */
const RECOVER_INTERVAL_MS = 2000

export class Library {
  private file: string
  /** Keyed by normalized path, in the order the videos were added. */
  private entries = new Map<string, LibraryEntry>()
  /** Called when a library that was unavailable at startup has been loaded after all. */
  onRecovered: (() => void) | null = null

  constructor(file: string, private beforeSourceRemoval?: (videoPath: string) => void) {
    this.file = file
    this.load()
  }

  /** Path of the renamed backup when a corrupt file is found (for notifying the user); null otherwise. */
  corruptBackup: string | null = null
  private saveTimer: ReturnType<typeof setTimeout> | null = null
  private dirty = false
  /**
   * Set while library.json exists but cannot be read or backed up: saving would overwrite the user's library with partial data.
   * Entries added meanwhile stay in memory and are merged once the file is available.
   */
  private blockedBy: unknown = null
  private lastSaveError: unknown = null

  private load(): void {
    const stored = this.read()
    if (stored) {
      this.entries = stored
      return
    }
    const timer = setInterval(() => {
      if (!this.blockedBy || this.recover()) clearInterval(timer)
    }, RECOVER_INTERVAL_MS)
    timer.unref?.()
  }

  /** Stored entries (none when the file is missing or corrupt); null, with `blockedBy` set, when the file must not be overwritten yet. */
  private read(): Map<string, LibraryEntry> | null {
    const entries = new Map<string, LibraryEntry>()
    let raw: string
    try {
      const readFile = (): string => fs.readFileSync(this.file, 'utf-8')
      // Only the first read waits for a lock: later ones run every few seconds on the main thread.
      raw = this.blockedBy ? readFile() : retryOnLockSync(readFile)
    } catch (err) {
      if (isMissingError(err)) {
        this.blockedBy = null
        return entries
      }
      // Unreadable (e.g. locked) is not corrupt.
      if (!this.blockedBy) console.error('Failed to read library, saving waits until it is readable:', err)
      this.blockedBy = err
      return null
    }
    try {
      const parsed: unknown = JSON.parse(raw)
      if (!Array.isArray(parsed)) throw new Error('library.json is not an array')
      for (const e of parsed) {
        // One malformed entry would crash later startup code; treat it as corruption so the file is backed up.
        if (!e || typeof e !== 'object' || typeof e.path !== 'string' || typeof e.status !== 'string') {
          throw new Error('library.json has an invalid entry')
        }
        const norm = normalizePath(e.path)
        if (!entries.has(norm)) entries.set(norm, e as LibraryEntry)
      }
    } catch (err) {
      // Corrupt file: rename it as a backup first so a later save() does not overwrite it with an empty array.
      entries.clear()
      const bak = path.join(path.dirname(this.file), `library.bak.${Date.now()}.json`)
      try {
        fs.renameSync(this.file, bak)
        this.corruptBackup = bak
      } catch (e) {
        if (!this.blockedBy) console.error('Failed to back up corrupt library, saving waits until it can be moved:', e)
        this.blockedBy = e
        return null
      }
      console.error('Library file is corrupt, moved aside:', err)
    }
    this.blockedBy = null
    return entries
  }

  /** Load a library that was unavailable, keeping what was added in the meantime; false while it is still unavailable. */
  private recover(): boolean {
    const merged = this.read()
    if (!merged) return false
    for (const entry of merged.values()) if (entry.status === 'analyzing') resetStale(entry)
    for (const [norm, entry] of this.entries) {
      const stored = merged.get(norm)
      merged.set(norm, stored ? mergeEntry(stored, entry) : entry)
    }
    this.entries = merged
    if (this.dirty) this.save()
    this.onRecovered?.()
    return true
  }

  /** Atomic write (tmp + fsync + rename); the original file is unchanged on failure. */
  save(): boolean {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    this.dirty = true
    if (this.blockedBy) return this.recover() && !this.dirty
    try {
      writeFileAtomicSync(this.file, JSON.stringify(this.getEntries(), null, 2))
      this.dirty = false
      this.lastSaveError = null
      return true
    } catch (err) {
      this.lastSaveError = err
      console.error('Failed to save library:', err)
      return false
    }
  }

  /** Why the pending changes are not on disk, as a coded error: callers that fail on it feed `code`/`syscall` to telemetry. */
  saveFailure(): Error & { code: string; syscall?: string } {
    const cause = this.blockedBy ?? this.lastSaveError
    const syscall = (cause as NodeJS.ErrnoException | null)?.syscall
    const summary = this.blockedBy ? 'library.json could not be read or backed up' : 'Failed to save library'
    return Object.assign(new Error(`${summary}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause }),
      { code: this.blockedBy ? 'LIBRARY_SAVE_BLOCKED' : 'LIBRARY_SAVE_FAILED', ...(typeof syscall === 'string' ? { syscall } : {}) })
  }

  /** Progress updates change memory only and are persisted at most once every 2 seconds (a 2-hour analysis will not write 4 times per second). */
  private scheduleSave(): void {
    this.dirty = true
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      if (this.dirty) this.save()
    }, 2000)
    this.saveTimer.unref?.()
  }

  /** Immediately persist pending changes (called before the app exits). */
  flush(): boolean {
    return !this.dirty || this.save()
  }

  getEntries(): LibraryEntry[] {
    return [...this.entries.values()]
  }

  /** Get a single entry by path. */
  get(videoPath: string): LibraryEntry | undefined {
    return this.entries.get(normalizePath(videoPath))
  }

  /**
   * Called at startup: entries left as 'analyzing' by a previous interrupted run (crash/forced close) are not in any queue,
   * so reset them to idle (pending/0/no analyzingSince) and return the number reset.
   */
  resetStaleAnalyzing(): number {
    let n = 0
    for (const e of this.entries.values()) {
      if (e.status === 'analyzing') {
        resetStale(e)
        n++
      }
    }
    if (n > 0) {
      this.save()
    }
    return n
  }

  add(paths: string[], source: 'recording' | 'external' = 'external', game?: GameId): LibraryEntry[] {
    const added: LibraryEntry[] = []
    let changed = false

    for (const p of paths) {
      if (!isSafeLocalVideoPath(p)) continue
      const ext = path.extname(p).toLowerCase()
      if (!SUPPORTED_EXTS.has(ext)) {
        continue
      }
      const norm = normalizePath(p)
      const entry = this.entries.get(norm)
      if (entry) {
        // A folder watcher may have imported the recording before finalization finishes.
        if (source === 'recording' && entry.source !== 'recording') {
          entry.source = source
          changed = true
        }
        if (game && !entry.game) {
          entry.game = game
          changed = true
        }
        continue
      }
      const created: LibraryEntry = {
        path: p,
        source,
        addedAt: Date.now(),
        favorite: false,
        status: 'pending',
        progress: 0,
        ...(game ? { game } : {})
      }
      this.entries.set(norm, created)
      added.push(created)
    }

    if (added.length > 0 || changed || this.dirty) {
      this.save()
    }
    return added
  }

  /**
   * Remove one entry. The source file is unlinked for recordings (they own it) and for every other entry only when
   * `opts.deleteSource` is true. A missing file is tolerated; any other failure keeps the entry (the error is thrown).
   */
  remove(videoPath: string, opts: RemoveOptions = {}): boolean {
    const entry = this.get(videoPath)
    if (!entry) return false
    if (entry.source === 'recording' || opts.deleteSource === true) {
      this.beforeSourceRemoval?.(entry.path)
      try {
        fs.unlinkSync(entry.path)
      } catch (err) {
        // Already-missing files can still be removed from the library; other failures retain the entry.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
    }
    this.entries.delete(normalizePath(videoPath))
    this.save()
    return true
  }

  /**
   * Remove several entries with the same per-entry rules as remove(): recording sources are unlinked (ENOENT tolerated),
   * and other sources are unlinked only when `opts.deleteSource` is true. A path whose source file cannot be deleted
   * stays in the library and is reported as failed. Persists once.
   */
  removeMany(paths: string[], opts: RemoveOptions = {}): { removed: string[]; failed: string[] } {
    const removed: string[] = []
    const failed: string[] = []
    for (const videoPath of paths) {
      const norm = normalizePath(videoPath)
      const entry = this.entries.get(norm)
      if (!entry) continue // Already gone (removed elsewhere, or a duplicate in this request): not a failure.
      if (entry.source === 'recording' || opts.deleteSource === true) {
        try { this.beforeSourceRemoval?.(entry.path) }
        catch { failed.push(entry.path); continue }
        try {
          fs.unlinkSync(entry.path)
        } catch (err) {
          // Already-missing files can still be removed from the library; other failures keep the entry.
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            failed.push(entry.path)
            continue
          }
        }
      }
      this.entries.delete(norm)
      removed.push(entry.path)
    }
    if (removed.length > 0) this.save()
    return { removed, failed }
  }

  toggleFavorite(videoPath: string): boolean {
    const entry = this.get(videoPath)
    if (entry) {
      entry.favorite = !entry.favorite
      this.save()
      return entry.favorite
    }
    return false
  }

  /** Return whether the patch changed the entry; persistence failures remain dirty for flush(). */
  update(videoPath: string, patch: Partial<LibraryEntry>): boolean {
    const entry = this.get(videoPath)
    const keys = Object.keys(patch) as (keyof LibraryEntry)[]
    if (entry && keys.some((key) => !isDeepStrictEqual(entry[key], patch[key]))) {
      Object.assign(entry, patch)
      if (keys.length > 0 && keys.every((k) => k === 'progress')) this.scheduleSave()
      else this.save()
      return true
    }
    return false
  }
}

export interface WatchFolderOptions {
  /** Milliseconds the file size must remain stable (default 5000, preserving existing behavior). */
  stabilityMs?: number
  /** File-size polling interval in milliseconds (default 500). */
  pollMs?: number
  /** Release probe override for tests; false means busy, ENOENT means removed. */
  isFileReleased?: (filePath: string) => Promise<boolean>
}

export const WATCH_RELEASE_TIMEOUT_MS = 10 * 60 * 1000

async function isFileReleased(filePath: string): Promise<boolean> {
  try {
    // Windows copies preallocate the final size before releasing the destination handle.
    const handle = await fs.promises.open(filePath, 'r+').catch(async (err: NodeJS.ErrnoException) => {
      if (!['EPERM', 'EACCES'].includes(err.code ?? '')) throw err
      // Windows copy writers also deny reads (engine: Permission denied); writers allowing reads report EBUSY on 'r+'.
      return fs.promises.open(filePath, 'r')
    })
    await handle.close()
    return true
  } catch (err) {
    if (['EBUSY', 'EPERM', 'EACCES'].includes((err as NodeJS.ErrnoException).code ?? '')) return false
    throw err
  }
}

export function watchFolder(dir: string, onAdd: (paths: string[]) => void, opts: WatchFolderOptions = {}): FSWatcher {
  const watcher = chokidar.watch(dir, {
    ignored: /(^|[\/\\])\../, // ignore dotfiles
    persistent: true,
    ignoreInitial: true,
    awaitWriteFinish: {
      stabilityThreshold: opts.stabilityMs ?? 5000,
      pollInterval: opts.pollMs ?? 500
    }
  })

  const probe = opts.isFileReleased ?? (process.platform === 'win32' ? isFileReleased : undefined)
  const pending = new Map<string, ReturnType<typeof setTimeout> | undefined>()
  /** Files still locked at the wait bound; a later write event starts a new bounded check instead of polling. */
  const timedOut = new Set<string>()
  let closed = false
  const close = watcher.close.bind(watcher)
  watcher.close = () => {
    closed = true
    for (const timer of pending.values()) clearTimeout(timer)
    pending.clear()
    timedOut.clear()
    return close()
  }

  watcher.on('change', (filePath) => {
    if (timedOut.delete(filePath)) track(filePath)
  })
  watcher.on('unlink', (filePath) => timedOut.delete(filePath))
  watcher.on('add', (filePath) => track(filePath))

  function track(filePath: string): void {
    if (closed || pending.has(filePath)) return
    if (!probe) {
      onAdd([filePath])
      return
    }
    pending.set(filePath, undefined)
    const deadline = Date.now() + WATCH_RELEASE_TIMEOUT_MS
    const check = async (): Promise<void> => {
      if (closed) return
      try {
        const released = await probe(filePath)
        if (closed) return
        if (released) {
          pending.delete(filePath)
          onAdd([filePath])
        } else if (Date.now() >= deadline) {
          pending.delete(filePath)
          timedOut.add(filePath)
          console.warn(`[Watch] Timed out waiting for file release: ${filePath}`)
        } else {
          pending.set(filePath, setTimeout(() => void check(), Math.min(opts.stabilityMs ?? 5000, deadline - Date.now())))
        }
      } catch (err) {
        pending.delete(filePath)
        if (!closed && (err as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.warn(`[Watch] Failed to check file release: ${filePath}`, err)
        }
      }
    }
    void check()
  }

  return watcher
}
