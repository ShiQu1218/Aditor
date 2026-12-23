import { mergeSavedEvents } from '../shared/events'
import { mergeOnReanalyze } from '../shared/clips'
import type { CacheDoc, Clip, EngineEvent } from '../shared/types'
import fs from 'fs'
import { normalizePath } from './library'
import { readJsonSync, writeFileAtomicSync } from './atomic-write'
import { cacheBelongsToVideo, cacheFilePath, legacyCacheFilePath, loadCacheDoc, resolveCacheFile, saveCacheDoc } from './cache-io'
import { tr } from '../shared/locale'

/** Reanalysis backup: v2 carries event/clip state; v3 carries a document edited during analysis. */
export function clipsBackupPath(cachePath: string): string {
  return cachePath.replace(/\.json$/i, '') + '.clips.json'
}

interface ReanalysisBackup {
  events: EngineEvent[]
  clips: Clip[]
  document?: CacheDoc
}

function readReanalysisBackup(cachePath: string): ReanalysisBackup | null {
  const data = readJsonSync(clipsBackupPath(cachePath)) as
    { version?: unknown; events?: unknown; clips?: unknown; document?: CacheDoc } | null
  if (data?.version === 3 && typeof data.document?.video?.path === 'string' && Array.isArray(data.document.events) && Array.isArray(data.document.clips)) {
    return { events: data.document.events, clips: data.document.clips, document: data.document }
  }
  if (!data || (data.version !== 1 && data.version !== 2) || !Array.isArray(data.clips)) return null
  return { events: data.version === 2 && Array.isArray(data.events) ? data.events as EngineEvent[] : [], clips: data.clips as Clip[] }
}

/** Read the backup clips; return null if missing, corrupt, or malformed. Throws when the backup exists but cannot be read. */
export function readClipsBackup(cachePath: string): Clip[] | null {
  return readReanalysisBackup(cachePath)?.clips ?? null
}

/** A cancelled new-format run can leave the old sidecar beside its legacy source. */
function readLegacyBackup(videoPath: string, cacheDir: string, currentPath: string): ReanalysisBackup | null {
  const legacyPath = legacyCacheFilePath(videoPath, cacheDir, true)
  if (legacyPath === currentPath) return null
  if (!cacheBelongsToVideo(legacyPath, videoPath)) return null
  return readReanalysisBackup(legacyPath)
}

/** Atomically write a backup (tmp + fsync + rename); log failures and return false. */
function writeReanalysisBackup(cachePath: string, events: EngineEvent[], clips: Clip[], document?: CacheDoc): boolean {
  const dest = clipsBackupPath(cachePath)
  try {
    writeFileAtomicSync(dest, JSON.stringify(document ? { version: 3, document } : { version: 2, events, clips }))
    return true
  } catch (err) {
    console.error('[Reanalysis] failed to write clips backup:', err)
    return false
  }
}

/** Keep edits out of the engine-owned file until analysis has committed its result. */
function savePendingCacheDoc(doc: CacheDoc): boolean {
  return writeReanalysisBackup(doc.cache_path, doc.events, doc.clips, doc)
}

function editedBackup(videoPath: string, cacheDir: string, beside: boolean): { path: string; backup: ReanalysisBackup } | null {
  const candidates = [cacheFilePath(videoPath, cacheDir, beside), cacheFilePath(videoPath, cacheDir, !beside), legacyCacheFilePath(videoPath, cacheDir, true)]
  let newest: { path: string; backup: ReanalysisBackup; time: number } | null = null
  for (const candidate of new Set(candidates)) {
    const backup = readReanalysisBackup(candidate)
    if (!backup?.document || normalizePath(backup.document.video.path) !== normalizePath(videoPath)) continue
    const time = fs.statSync(clipsBackupPath(candidate)).mtimeMs
    if (!newest || time > newest.time) newest = { path: candidate, backup, time }
  }
  return newest
}

/** Reopening a source must include edits saved while its engine cache was being replaced. */
export function loadCacheWithEdits(videoPath: string, cacheDir: string, beside = false): unknown | null {
  const source = resolveCacheFile(videoPath, cacheDir, beside)
  const doc = loadCacheDoc(source) as CacheDoc | null
  const backup = editedBackup(videoPath, cacheDir, beside)?.backup ?? readReanalysisBackup(source)
  if (!backup) return doc
  if (!doc) return backup.document ?? null
  return { ...doc, events: mergeSavedEvents(backup.events, doc.events ?? []), clips: backup.clips, app: backup.document?.app ?? doc.app }
}

/** Existing interrupted-analysis backups must also receive later edits. */
export function saveCacheEdits(doc: CacheDoc, cacheDir: string, beside: boolean, activePath?: string): boolean {
  const pending = editedBackup(doc.video.path, cacheDir, beside)
  const target = activePath ?? pending?.path ?? doc.cache_path
  if (activePath || pending || doc.analysis?.status === 'partial' || fs.existsSync(clipsBackupPath(target))) {
    return savePendingCacheDoc({ ...doc, cache_path: target })
  }
  return saveCacheDoc(doc)
}

function backupTime(cachePath: string): number {
  return fs.statSync(clipsBackupPath(cachePath)).mtimeMs
}

function deleteClipsBackup(cachePath: string): void {
  try {
    fs.unlinkSync(clipsBackupPath(cachePath))
  } catch {}
}

/** Snapshot the existing cache before analysis, migrating a fallback document to the active write path. */
export interface PriorCache {
  events: EngineEvent[]
  clips: Clip[]
  /** Whether analysis of the old document was complete (partial = resume after interrupted first analysis, not a reanalysis). */
  done: boolean
  /** Used to detect when the engine returns a cache hit directly: identical video and analysis means no reanalysis occurred. */
  fingerprint: string
  /** Preferred cache path whose backup must survive cancellation/failure. */
  backupPath: string
  /** Source backup copied to backupPath; removed once its clips are merged, or switching back would replay it. */
  sourceBackupPath?: string
  /** A prior merge failed; a cache hit still needs to restore this backup. */
  pendingRestore?: boolean
}

const fingerprintOf = (doc: Partial<CacheDoc>): string => JSON.stringify([doc.video ?? null, doc.analysis ?? null])

/**
 * Called before analysis: read the existing cache and maintain a full user-state backup.
 * - Cache document `done`: write its events and clips to the backup (replacing the old backup; during reanalysis the engine overwrites the cache with a partial document).
 * - Cache document `partial` (cancelled/interrupted last time): keep the existing backup and continue using its events and clips.
 * - Prefer the backup over document state (which may be incomplete); ignore corrupt backups.
 * No cache and no backup → null (first analysis).
 * Throws when existing state cannot be read or backed up, because the engine is about to replace it.
 */
export function capturePriorCache(videoPath: string, cacheDir: string, beside = false): PriorCache | null {
  try {
    return snapshotPriorCache(videoPath, cacheDir, beside)
  } catch (cause) {
    console.error('[Reanalysis] failed to capture the existing cache:', cause)
    throw new Error(tr('無法備份編輯內容，已停止重新分析'), { cause })
  }
}

function snapshotPriorCache(videoPath: string, cacheDir: string, beside: boolean): PriorCache | null {
  const cachePath = cacheFilePath(videoPath, cacheDir, beside)
  const sourcePath = resolveCacheFile(videoPath, cacheDir, beside)
  const sourceBackup = readReanalysisBackup(sourcePath)
  const editing = editedBackup(videoPath, cacheDir, beside)?.backup
  const legacyBackup = readLegacyBackup(videoPath, cacheDir, sourcePath)
  let doc = loadCacheDoc(sourcePath) as (Partial<CacheDoc> & { base_events?: EngineEvent[] }) | null
  if (doc && sourcePath !== cachePath) {
    const migrated = { ...doc, cache_path: cachePath }
    if (saveCacheDoc(migrated as { cache_path: string })) doc = migrated
  }
  const hasDoc = !!doc && typeof doc === 'object'
  const docDone = hasDoc && doc!.analysis?.status === 'done'
  const docClips = hasDoc && Array.isArray(doc!.clips) ? doc!.clips! : []

  // A backup still beside a done cache was never merged back (restore write failed or the app quit first); keep it.
  // A migrated source carries its own unmerged backup; when both locations have one, the newer backup wins.
  const ownBackup = readReanalysisBackup(cachePath)
  const sourceWins = sourcePath !== cachePath && !!sourceBackup && (!ownBackup || backupTime(sourcePath) > backupTime(cachePath))
  const unconsumed = docDone && !editing ? (sourceWins ? sourceBackup : ownBackup) : null
  if (docDone && !editing && !unconsumed && !writeReanalysisBackup(cachePath, (doc!.events ?? []) as EngineEvent[], docClips as Clip[])) {
    throw new Error('Failed to write the clips backup')
  }
  const targetBackup = readReanalysisBackup(cachePath)
  const backup = editing ?? (sourceWins ? sourceBackup : targetBackup) ?? sourceBackup ?? legacyBackup
  if (backup && (backup !== targetBackup || editing) && !writeReanalysisBackup(cachePath, backup.events, backup.clips, backup.document)) {
    throw new Error('Failed to write the clips backup')
  }
  if (hasDoc && !docDone && backup?.events.length && !Array.isArray(doc!.base_events)) {
    const withBase = { ...doc, cache_path: cachePath, base_events: backup.events }
    if (saveCacheDoc(withBase as { cache_path: string })) doc = withBase
  }
  if (!hasDoc && !backup) return null
  return {
    events: backup?.events ?? (Array.isArray(doc?.events) ? doc.events as EngineEvent[] : []),
    clips: backup?.clips ?? docClips as Clip[],
    done: docDone || backup !== null,
    fingerprint: hasDoc ? fingerprintOf(doc!) : '',
    backupPath: cachePath,
    pendingRestore: !!unconsumed,
    // Merged or superseded either way; leaving it would replay old state after switching back.
    ...(sourceBackup && sourcePath !== cachePath ? { sourceBackupPath: sourcePath } : {})
  }
}

/**
 * Called after analysis **succeeds**. The engine's `merge_clips` keeps only manual clips and overwrites the cache, so during reanalysis
 * main restores clips using `mergeOnReanalyze(oldClips, [])` (keep manual clips; keep added AI clips and mark them stale;
 * discard suggested/skipped clips), and sets `app.suggestionsPending = true` so Studio recomputes suggestions on open (once only).
 *
 * Without pending user edits, leave first/incomplete analyses and non-forced cache hits unchanged.
 * Pending edits are restored even on a first analysis or cache hit; incomplete results keep their backup.
 * This function is not called on cancellation/failure: leave the backup beside the cache so a resume/rerun can keep using it
 * (the engine has already overwritten the cache with a partial containing only manual clips before cancellation).
 */
export function preserveClipsAfterReanalysis(
  prior: PriorCache | null,
  result: CacheDoc,
  videoPath: string,
  cacheDir: string,
  beside = false,
  force = false
): boolean {
  if (!result || result.analysis?.status !== 'done') return false
  const editing = editedBackup(videoPath, cacheDir, beside)
  if (!editing && (!prior || !prior.done)) return false
  const saved = editing?.backup ?? prior!
  const cachePath = result.cache_path || prior?.backupPath || cacheFilePath(videoPath, cacheDir, beside)
  const cacheHit = !force && !prior?.pendingRestore && prior?.fingerprint === fingerprintOf(result)
  if (cacheHit && !editing) {
    // The engine returned the cache directly: no reanalysis occurred, so the backup just created is no longer needed.
    deleteClipsBackup(cachePath)
    return false
  }
  const doc: CacheDoc = {
    ...result,
    cache_path: cachePath,
    events: mergeSavedEvents(saved.events, result.events ?? []),
    clips: cacheHit ? saved.clips : mergeOnReanalyze(saved.clips, []),
    app: cacheHit ? { ...result.app, ...editing?.backup.document?.app } : { ...result.app, suggestionsPending: true }
  }
  const ok = saveCacheDoc(doc)
  // Delete the backup only after the rewrite succeeds; keep it on failure for the next attempt.
  if (ok) {
    for (const backupPath of new Set([cachePath, prior?.backupPath, prior?.sourceBackupPath, editing?.path])) if (backupPath) deleteClipsBackup(backupPath)
    for (const candidate of [cacheFilePath(videoPath, cacheDir, !beside), legacyCacheFilePath(videoPath, cacheDir, true)]) {
      const edited = readReanalysisBackup(candidate)?.document
      if (edited && normalizePath(edited.video.path) === normalizePath(videoPath)) deleteClipsBackup(candidate)
    }
  }
  return ok
}
