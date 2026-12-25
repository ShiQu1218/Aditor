import { checkExecutable } from '../child-spawn'
import fs from 'fs'
import path from 'path'
import { spawn } from 'child_process'
import { createHash } from 'crypto'
import { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import type { LiveMatch, PostRecordAnalysis, RecordingMode } from '../../shared/recording'
import type { RecordingDeps } from './index'
import type { MatchAppender } from './match-append'
import { isTrusted, writeLiveCache, type LiveFile } from './live-cache'
import { finalizeObsSession } from './obs-finalize'
import { tr } from '../../shared/locale'
import { recordingError } from './errors'
import { DAY_FOLDER_PATTERN, dayFolderName } from '../../shared/storage'
import { DEFAULT_GAME, GAMES, gameOf, type GameId } from '../../shared/games'
import { outputWasRemoved } from './removed-output'
import { linkOrCopyExclusive, retryOnLock } from '../atomic-write'

export interface SessionSnapshot {
  startedAt: number
  postAnalysis: PostRecordAnalysis
  mode: RecordingMode
  gameAspect?: string | null
  /** Absent in recordings made before multi-game support (Apex). */
  game?: GameId
}

export interface IndexEntry { seq: number; pts: number; dur: number }
interface Finalized {
  outputPath: string
  postAnalysis: PostRecordAnalysis
  analysisQueued: boolean
  /** Whether live.json has been converted to an analysis cache (phase 3; absent in older markers means not converted). */
  liveCached?: boolean
  /** Live results are equivalent to offline analysis, so do not enqueue a full analysis. */
  liveTrusted?: boolean
}

export async function writeJson(file: string, value: unknown): Promise<void> {
  const temp = file + '.tmp'
  const handle = await fs.promises.open(temp, 'w')
  try {
    await handle.writeFile(JSON.stringify(value), 'utf8')
    await handle.sync()
  } finally { await handle.close() }
  await renameWithRetry(temp, file)
}

// Antivirus, the indexer and sync clients open files right after FFmpeg or the recorder finishes writing them.
const renameWithRetry = (from: string, to: string): Promise<void> => retryOnLock(() => fs.promises.rename(from, to))
export const unlinkWithRetry = (file: string): Promise<void> => retryOnLock(() => fs.promises.unlink(file))

const REMOVE_RETRY = { maxRetries: 5, retryDelay: 200 }
/** Written before a finished removal and deleted last: recovery then only finishes the removal instead of finalizing leftovers. */
const CLEANUP_FILE = 'cleanup.json'
/**
 * Media first, then the index, then recording.json, then every other marker (JSON, .tmp, and `removed-*` deletion intents,
 * which must outlive the segments or recovery would cut a deleted match again), and the cleanup sentinel last.
 * Without recording.json and index.jsonl, any leftover (native or OBS) reaches the "no segments" removal on recovery.
 */
const removalRank = (name: string): number =>
  /\.(?:m4s|mp4)$/i.test(name) ? 0 : name === 'index.jsonl' ? 1 : name === 'recording.json' ? 2 : name === CLEANUP_FILE ? 4 : 3

/**
 * Remove a finished work directory. Right after the recorder or FFmpeg exits, antivirus and indexers can still hold
 * a segment open, so Windows reports EBUSY/EPERM; Node retries each file with linear backoff before giving up.
 * Stopping at the first failure keeps every marker while any media remains, so recovery only redoes the removal;
 * once the media is gone, leftover markers lead recovery to the "no segments" removal.
 */
export async function removeSessionDir(dir: string): Promise<void> {
  const names = (await fs.promises.readdir(dir)).sort((a, b) => removalRank(a) - removalRank(b))
  for (const name of names) await fs.promises.rm(path.join(dir, name), { recursive: true, force: true, ...REMOVE_RETRY })
  await fs.promises.rm(dir, { recursive: true, ...REMOVE_RETRY })
}

/** Removal after the outputs were published (or nothing was recorded) must not fail finalization; startup recovery retries it. */
export async function removeFinishedSessionDir(dir: string, deps: RecordingDeps): Promise<void> {
  try {
    await writeJson(path.join(dir, CLEANUP_FILE), {})
    await removeSessionDir(dir)
  }
  catch (error) {
    console.error('[recording] Failed to remove the finished work directory; startup recovery will retry:', error)
    try { deps.log?.(`session cleanup failed: ${dir}: ${String(error)}`) } catch { /* Diagnostic logging must not affect finalization. */ }
  }
}

/** Delete only direct children of .sessions; reject junctions and symbolic links. */
export async function validateSessionDir(dir: string): Promise<string> {
  const resolved = path.resolve(dir)
  const parent = path.dirname(resolved)
  if (path.basename(parent) !== '.sessions' ||
      (await fs.promises.lstat(parent)).isSymbolicLink() ||
      (await fs.promises.lstat(resolved)).isSymbolicLink() ||
      !(await fs.promises.stat(resolved)).isDirectory()) {
    throw recordingError('SESSION_DIR_INVALID', tr('錄影工作目錄無效：{resolved}', { resolved }))
  }
  return resolved
}

export async function readIndex(dir: string): Promise<IndexEntry[]> {
  let text: string
  try { text = await fs.promises.readFile(path.join(dir, 'index.jsonl'), 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const lines = text.split('\n')
  const entries: IndexEntry[] = []
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue
    let entry: IndexEntry
    try { entry = JSON.parse(lines[i]) }
    catch (error) {
      if (i === lines.length - 1) break
      throw recordingError('INDEX_LINE_INVALID', tr('錄影索引第 {line} 行無效：{error}', { line: i + 1, error: String(error) }))
    }
    if (!entry || !Number.isSafeInteger(entry.seq) || entry.seq <= (entries.at(-1)?.seq ?? 0) ||
        !Number.isFinite(entry.pts) || entry.pts < 0 || !Number.isFinite(entry.dur) || entry.dur <= 0) {
      throw recordingError('INDEX_ENTRY_INVALID', tr('錄影索引第 {line} 行的序號或時間無效', { line: i + 1 }))
    }
    entries.push(entry)
  }
  return entries
}

async function snapshot(dir: string, fallback: PostRecordAnalysis): Promise<SessionSnapshot> {
  try {
    const value = JSON.parse(await fs.promises.readFile(path.join(dir, 'recording.json'), 'utf8'))
    if (!Number.isFinite(value.startedAt) || !['none', 'afterExit', 'perMatch'].includes(value.postAnalysis)) {
      throw recordingError('SNAPSHOT_INVALID', tr('錄影設定快照無效'))
    }
    return { ...value, mode: value.mode === 'match' ? 'match' : 'session', game: gameOf(value.game) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const meta = JSON.parse(await fs.promises.readFile(path.join(dir, 'session.json'), 'utf8'))
  const startedAt = Date.parse(meta.started_at)
  if (!Number.isFinite(startedAt)) throw recordingError('START_TIME_INVALID', tr('錄影開始時間無效'))
  return { startedAt, postAnalysis: fallback, mode: 'session' }
}

export const MATCH_PRE_PAD_SEC = 5
export const MATCH_POST_PAD_SEC = 5
/** Match ends are dated back once confirmed. Staying this far behind an open match keeps footage after its end out of the running copy. */
const APPEND_LAG_SEC = 30

/** Keep complete segments covering five seconds before and after a match; select only recorded segments intersecting the range. */
export function selectMatchEntries(entries: readonly IndexEntry[], start: number, end: number): IndexEntry[] {
  return entries.filter((entry) => entry.pts + entry.dur > start - MATCH_PRE_PAD_SEC && entry.pts < end + MATCH_POST_PAD_SEC)
}

interface MatchCut {
  index: number
  start: number
  end: number
  firstSeq: number
  lastSeq: number
  outputPath: string
  analysisQueued: boolean
  liveCached: boolean
  liveTrusted: boolean
}

interface MatchMarker { cuts: MatchCut[]; skipped?: number[] }

interface MatchCutOptions {
  finishing?: boolean
  failed?: Set<number>
  onCut?: (outputPath: string) => void
  onError?: (error: unknown) => void
  append?: MatchAppender
}

function cutError(index: number, error: unknown, options: MatchCutOptions): void {
  if (!options.onError) throw error
  options.failed?.add(index)
  options.onError(error)
}

export async function readOptional<T>(file: string): Promise<T | null> {
  try { return JSON.parse(await fs.promises.readFile(file, 'utf8')) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/** Publish without replacing a file created after the output name was reserved. */
export async function publishRecordingPart(part: string, output: string): Promise<void> {
  await linkOrCopyExclusive(part, output)
  await unlinkWithRetry(part)
}

async function fileDigest(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

/** The output file must be directly under outputDir (legacy) or outputDir/<YYYY-MM-DD>/. */
export function inOutputDir(outputPath: unknown, outputDir: string): boolean {
  if (typeof outputPath !== 'string') return false
  const parent = path.dirname(path.resolve(outputPath))
  const root = path.resolve(outputDir)
  return parent === root || (path.dirname(parent) === root && DAY_FOLDER_PATTERN.test(path.basename(parent)))
}

function outputInDir(outputPath: string, outputDir: string): boolean {
  return inOutputDir(outputPath, outputDir) &&
    path.extname(outputPath).toLowerCase() === '.mp4' && !outputPath.endsWith('.part.mp4')
}

async function isMissing(file: string): Promise<boolean> {
  try { await fs.promises.lstat(file); return false }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw error
  }
}

/** An output deleted outside the app (Explorer, antivirus) is cut again from the kept segments instead of failing every recovery. */
async function outputLostWithSegments(dir: string, output: string, entries: readonly IndexEntry[]): Promise<boolean> {
  return !outputWasRemoved(dir, output) && await isMissing(output) && (await presentEntries(dir, entries)).present.length > 0
}

async function validateCut(cut: MatchCut, outputDir: string): Promise<void> {
  if (!outputInDir(cut.outputPath, outputDir) || !(await fs.promises.lstat(cut.outputPath)).isFile()) {
    throw recordingError('MATCH_OUTPUT_INVALID', tr('逐局影片路徑無效或檔案遺失'))
  }
}

/**
 * The reserved file is recorded in the work directory; recovery removes only this session's temporary file.
 * Returns the output path when the reservation is stale (the marker lists it, but both the output and the part
 * are gone), so the caller can drop the marker entry and finalize again from the segments.
 */
export async function resumeMatchPart(dir: string, marker: { cuts: { outputPath: string }[] }): Promise<string | null> {
  const file = path.join(dir, 'match-part.json')
  const pending = await readOptional<{ output: string; part: string }>(file)
  if (!pending) return null
  if (!outputInDir(pending.output, path.dirname(path.dirname(dir))) || pending.part !== pending.output.slice(0, -4) + '.part.mp4') {
    throw recordingError('MATCH_PART_PATH_INVALID', tr('逐局暫存影片路徑無效'))
  }
  if (marker.cuts.some((cut) => cut.outputPath === pending.output)) {
    let stat: fs.Stats | null = null
    try {
      stat = await fs.promises.lstat(pending.part)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (!stat) {
      if (fs.existsSync(pending.output)) {
        await unlinkWithRetry(file)
        return null
      }
      // Keep the reservation until the caller has persisted removal of the stale marker.
      return pending.output
    }
    if (!stat.isFile() || stat.isSymbolicLink()) throw recordingError('MATCH_PART_NOT_FILE', tr('逐局暫存影片不是一般檔案'))
    if (fs.existsSync(pending.output)) {
      const outputStat = await fs.promises.lstat(pending.output)
      // A completed link/copy may precede a crash; only discard the part when both files contain the same video.
      if (!outputStat.isFile() || outputStat.isSymbolicLink() || outputStat.size !== stat.size ||
          await fileDigest(pending.part) !== await fileDigest(pending.output)) {
        throw recordingError('OUTPUT_EXISTS', tr('輸出影片已存在：{output}', { output: pending.output }))
      }
      await unlinkWithRetry(pending.part)
    } else {
      await publishRecordingPart(pending.part, pending.output)
    }
  } else {
    await unlinkWithRetry(pending.part).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
  }
  await unlinkWithRetry(file)
  return null
}

/** Drop a cut whose reservation cannot be completed so the match is cut again from its segments. */
async function dropStaleCut(dir: string, marker: MatchMarker, outputPath: string): Promise<void> {
  const cuts = marker.cuts.filter((cut) => cut.outputPath !== outputPath)
  if (cuts.length === marker.cuts.length) return
  marker.cuts = cuts
  await writeJson(path.join(dir, 'matches.json'), marker)
  await resumeMatchPart(dir, marker)
}

async function remuxMatch(dir: string, deps: RecordingDeps, config: SessionSnapshot, marker: MatchMarker,
  index: number, match: { start: number; end: number }, entries: IndexEntry[], append?: MatchAppender
): Promise<MatchCut> {
  const outputDir = path.dirname(path.dirname(dir))
  const { output, part } = await reserveOutput(outputDir, outputBase(config.startedAt + entries[0].pts * 1000, config.game), config.startedAt + entries[0].pts * 1000)
  const pending = path.join(dir, 'match-part.json')
  let recorded = false
  try {
    await writeJson(pending, { output, part })
    for (const file of segmentPaths(dir, entries)) {
      const stat = await fs.promises.lstat(file)
      if (!stat.isFile() || stat.isSymbolicLink()) throw recordingError('MATCH_SEGMENT_INVALID', tr('逐局剪檔缺少有效片段：{file}', { file }))
    }
    if (!await append?.finish(index, entries, part)) await remux(deps.ffmpegPath, segmentPaths(dir, entries), part, config)
    if (fs.existsSync(output)) throw recordingError('OUTPUT_EXISTS', tr('輸出影片已存在：{output}', { output }))
    const cut: MatchCut = { index, ...match, firstSeq: entries[0].seq, lastSeq: entries.at(-1)!.seq,
      outputPath: output, analysisQueued: false, liveCached: false, liveTrusted: false }
    // Persist the marker before publishing so recovery can reuse the temporary file without leaving an unregistered final video.
    await writeJson(path.join(dir, 'matches.json'), { ...marker, cuts: [...marker.cuts, cut] })
    marker.cuts.push(cut)
    recorded = true
    await publishRecordingPart(part, output)
    await unlinkWithRetry(pending)
    return cut
  } catch (error) {
    if (!recorded) {
      await fs.promises.unlink(part).catch(() => {})
      await fs.promises.unlink(pending).catch(() => {})
    }
    throw error
  }
}

function segmentPath(dir: string, seq: number): string {
  return path.join(dir, `seg_${String(seq).padStart(6, '0')}.m4s`)
}

export function segmentPaths(dir: string, entries: readonly IndexEntry[]): string[] {
  return [path.join(dir, 'init.mp4'), ...entries.map((entry) => segmentPath(dir, entry.seq))]
}

/** Drop indexed segments whose files are gone (for example removed by antivirus or a sync client) so the rest can still be output with a gap. */
async function presentEntries(dir: string, entries: readonly IndexEntry[]): Promise<{ present: IndexEntry[]; missing: number }> {
  const present: IndexEntry[] = []
  for (const entry of entries) {
    const file = segmentPath(dir, entry.seq)
    let stat: fs.Stats
    try { stat = await fs.promises.lstat(file) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    if (!stat.isFile() || stat.isSymbolicLink()) throw recordingError('SEGMENT_NOT_FILE', tr('錄影段落不是一般檔案：{file}', { file }))
    present.push(entry)
  }
  return { present, missing: entries.length - present.length }
}

/** A fragment cut off mid-write ends inside a box or is zero-filled; FFmpeg can exit 0 on it with no frames in the output. */
async function isWholeFragment(file: string): Promise<boolean> {
  const handle = await fs.promises.open(file, 'r')
  try {
    const { size } = await handle.stat()
    const header = Buffer.alloc(16)
    const types = new Set<string>()
    let offset = 0
    while (offset + 8 <= size) {
      await handle.read(header, 0, header.length, offset)
      const short = header.readUInt32BE(0)
      const length = short === 1 ? Number(header.readBigUInt64BE(8)) : short
      if (length < 8) return false
      types.add(header.toString('latin1', 4, 8))
      offset += length
    }
    return offset === size && types.has('moof') && types.has('mdat')
  } finally { await handle.close() }
}

/**
 * The indexed segments, or, when the index was lost, the whole segments on disk (with no timeline: pts and dur are 0).
 * A cut-off last segment is left out; a damaged earlier one yields no entries, so nothing gets deleted after a partial output.
 */
async function recordedEntries(dir: string): Promise<{ entries: IndexEntry[]; unindexed: boolean; footage: boolean }> {
  const indexed = await readIndex(dir)
  if (indexed.length) return { entries: indexed, unindexed: false, footage: true }
  const seqs = (await fs.promises.readdir(dir)).flatMap((name) => /^seg_(\d{6,})\.m4s$/.exec(name)?.[1] ?? [])
    .map(Number).sort((a, b) => a - b)
  const filled: number[] = []
  // The recorder opens a segment file before writing its first frame; an empty one holds no footage.
  for (const seq of seqs) if ((await fs.promises.lstat(segmentPath(dir, seq))).size > 0) filled.push(seq)
  const entries: IndexEntry[] = []
  for (const [i, seq] of filled.entries()) {
    if (await isWholeFragment(segmentPath(dir, seq))) entries.push({ seq, pts: 0, dur: 0 })
    else if (i < filled.length - 1) return { entries: [], unindexed: true, footage: true }
  }
  return { entries, unindexed: true, footage: filled.length > 0 }
}

function reportMissing(deps: RecordingDeps, missing: number, output: string): void {
  if (missing <= 0) return
  const message = tr('有 {count} 個錄影段落檔案遺失（可能被防毒或同步程式移除），已略過缺少的部分並輸出：{output}',
    { count: missing, output: path.basename(output) })
  try { deps.log?.(`notice warning: ${message}`) } catch { /* Diagnostic logging must not affect finalization. */ }
  deps.notify('warning', message)
}

async function completeCut(dir: string, deps: RecordingDeps, config: SessionSnapshot, marker: MatchMarker,
  cut: MatchCut, entries: IndexEntry[], finishing: boolean, trusted: boolean
): Promise<void> {
  if (outputWasRemoved(dir, cut.outputPath)) return
  try { await validateCut(cut, path.dirname(path.dirname(dir))) }
  catch (error) { if (outputWasRemoved(dir, cut.outputPath)) return; throw error }
  if (outputWasRemoved(dir, cut.outputPath)) return
  addRecorded(deps, [cut.outputPath], config.game)
  if (!cut.liveCached || (finishing && trusted && !cut.liveTrusted)) {
    try {
      const summary = await writeLiveCache(dir, cut.outputPath, deps, entries, {
        forceUntrusted: !finishing, overwriteLive: finishing && trusted
      })
      if (summary) {
        deps.onLiveAnalysis?.(cut.outputPath, summary)
        cut.liveCached = true
        cut.liveTrusted = summary.trusted
      }
    } catch (error) {
      console.error('[recording] Failed to convert per-match live events into an analysis cache:', error)
    }
  }
  await writeJson(path.join(dir, 'matches.json'), marker)
  if (!cut.analysisQueued && (config.postAnalysis === 'perMatch' ||
      (finishing && config.postAnalysis === 'afterExit' && !cut.liveTrusted))) {
    deps.enqueueAnalysis(cut.outputPath)
    cut.analysisQueued = true
    await writeJson(path.join(dir, 'matches.json'), marker)
  }
}

export function liveMatches(live: LiveFile | null): LiveMatch[] {
  if (!Array.isArray(live?.matches)) return []
  return live.matches.filter((match): match is LiveMatch => !!match && Number.isFinite(match.start) && match.start >= 0 &&
    (match.end === null || (Number.isFinite(match.end) && match.end >= match.start)))
}

/** Callers must serialize this operation. Failures during recording are retried at finalization and do not affect capture or live playback. */
export async function cutMatches(dir: string, deps: RecordingDeps, options: MatchCutOptions = {}): Promise<string[]> {
  const finishing = options.finishing === true
  dir = await validateSessionDir(dir)
  const config = await snapshot(dir, deps.getSettings().postAnalysis)
  if (config.mode !== 'match') return []
  const entries = await readIndex(dir)
  const live = await readOptional<LiveFile>(path.join(dir, 'live.json'))
  const matches = liveMatches(live)
  const retainedFrom = live?.retained_from
  const retainedEntries = typeof retainedFrom === 'number' && Number.isFinite(retainedFrom) && retainedFrom >= 0
    ? entries.filter(entry => entry.pts >= retainedFrom) : entries
  const last = entries.at(-1)
  if (finishing && last && matches.at(-1)?.end === null) {
    matches[matches.length - 1] = { start: matches.at(-1)!.start, end: last.pts + last.dur }
    await writeJson(path.join(dir, 'live.json'), { ...live, matches })
  }
  const marker = await readOptional<MatchMarker>(path.join(dir, 'matches.json')) ?? { cuts: [] }
  if (!Array.isArray(marker.cuts) || (marker.skipped !== undefined && !Array.isArray(marker.skipped))) {
    throw recordingError('MATCH_MARKER_INVALID', tr('逐局剪檔紀錄無效'))
  }
  const stale = await resumeMatchPart(dir, marker)
  if (stale) await dropStaleCut(dir, marker, stale)
  const trusted = finishing && !!live && isTrusted(live)
  for (const cut of marker.cuts) {
    if (!finishing && (options.failed?.has(cut.index) ||
        (cut.liveCached && (config.postAnalysis !== 'perMatch' || cut.analysisQueued)))) continue
    const range = entries.filter((entry) => entry.seq >= cut.firstSeq && entry.seq <= cut.lastSeq)
    if (await outputLostWithSegments(dir, cut.outputPath, range)) {
      // Dropping the cut lets the loop below cut this match again.
      await dropStaleCut(dir, marker, cut.outputPath)
      continue
    }
    try { await completeCut(dir, deps, config, marker, cut, range, finishing, trusted) }
    catch (error) { cutError(cut.index, error, options) }
  }
  const outputs: string[] = []
  for (const [index, match] of matches.entries()) {
    if (marker.cuts.some((cut) => cut.index === index) || marker.skipped?.includes(index) ||
        (!finishing && options.failed?.has(index))) continue
    const end = match.end
    if (end === null || (!finishing && !entries.some((entry) => entry.pts >= end + MATCH_POST_PAD_SEC))) {
      if (last) await options.append?.advance(index, selectMatchEntries(retainedEntries, match.start, end ?? last.pts - APPEND_LAG_SEC), config)
      continue
    }
    const { present: range, missing } = await presentEntries(dir, selectMatchEntries(retainedEntries, match.start, end))
    if (!range.length) {
      if (finishing && missing > 0) {
        marker.skipped = [...(marker.skipped ?? []), index]
        await writeJson(path.join(dir, 'matches.json'), marker)
        deps.notify('warning', tr('第 {index} 局的錄影片段檔案全部遺失，已略過此局', { index: index + 1 }))
      } else {
        cutError(index, recordingError('MATCH_SEGMENTS_MISSING', tr('對局範圍沒有錄影片段，已保留工作')), options)
      }
      continue
    }
    try {
      const cut = await remuxMatch(dir, deps, config, marker, index, { start: match.start, end }, range, options.append)
      reportMissing(deps, missing, cut.outputPath)
      await completeCut(dir, deps, config, marker, cut, range, finishing, trusted)
      outputs.push(cut.outputPath)
      options.onCut?.(cut.outputPath)
    } catch (error) {
      cutError(index, error, options)
      // If the marker was written but publication failed, restore the temporary file before the next match can overwrite this reservation.
      const stale = await resumeMatchPart(dir, marker)
      if (stale) await dropStaleCut(dir, marker, stale)
    }
  }
  return outputs
}

export function outputBase(startedAt: number, game?: GameId): string {
  const date = new Date(startedAt)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${GAMES[gameOf(game)].filePrefix}_${dayFolderName(startedAt)}_${pad(date.getHours())}-${pad(date.getMinutes())}`
}

/** Place output in `<outputDir>/<local start date>/`; check `_2`, `_3`, and similar collisions within that date folder. */
export async function reserveOutput(outputDir: string, base: string, startedAt: number): Promise<{ output: string; part: string }> {
  const dayDir = path.join(outputDir, dayFolderName(startedAt))
  await fs.promises.mkdir(dayDir, { recursive: true })
  for (let n = 1; ; n++) {
    const output = path.join(dayDir, `${base}${n === 1 ? '' : `_${n}`}.mp4`)
    try { await fs.promises.access(output); continue } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const part = output.slice(0, -4) + '.part.mp4'
    try {
      const handle = await fs.promises.open(part, 'wx')
      await handle.close()
      return { output, part }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
}

/** Add finished outputs with the recorded game; Apex stays untagged, as its MP4s do. */
export function addRecorded(deps: RecordingDeps, paths: string[], game?: GameId): void {
  if (game && game !== DEFAULT_GAME) deps.addToLibrary(paths, game)
  else deps.addToLibrary(paths)
}

/** MP4 tags the engine reads back for offline analysis; the game tag lets it skip sampling-based game detection. */
export function gameMetadataArgs(config: { gameAspect?: string | null; game?: GameId }, layout = '+faststart'): string[] {
  const tags = [
    ...(config.gameAspect ? [`aditor_game_aspect=${config.gameAspect}`] : []),
    ...(config.game ? [`aditor_game=${config.game}`] : [])
  ]
  return [...tags.flatMap((tag) => ['-metadata', tag]), '-movflags', tags.length ? `${layout}+use_metadata_tags` : layout]
}

export async function* segmentChunks(files: string[]): AsyncGenerator<Buffer> {
  for (const file of files) {
    const stat = await fs.promises.lstat(file)
    if (!stat.isFile() || stat.isSymbolicLink()) throw recordingError('SEGMENT_NOT_FILE', tr('錄影段落不是一般檔案：{file}', { file }))
    for await (const chunk of fs.createReadStream(file)) yield chunk as Buffer
  }
}

async function remux(ffmpeg: string, files: string[], output: string, config: SessionSnapshot): Promise<void> {
  checkExecutable(ffmpeg)
  const proc = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'mp4', '-i', 'pipe:0',
    '-map', '0', '-c', 'copy', ...gameMetadataArgs(config), output],
  { windowsHide: true, stdio: 'pipe' })
  let stderr = Buffer.alloc(0)
  proc.stdout.resume()
  proc.stderr.on('data', (chunk: Buffer) => { stderr = Buffer.concat([stderr, chunk]).subarray(-65536) })
  const exited = new Promise<void>((resolve, reject) => {
    proc.once('error', reject)
    proc.once('close', (code) => code === 0 ? resolve() : reject(
      new Error(tr('錄影串接失敗（{code}）：{stderr}', { code, stderr: stderr.toString('utf8') }))))
  })
  try { await Promise.all([pipeline(Readable.from(segmentChunks(files)), proc.stdin), exited]) }
  catch (error) {
    proc.kill()
    await exited.catch(() => {})
    // A refused segment is not an ffmpeg failure; keep its own code.
    if ((error as { code?: unknown } | null)?.code === 'SEGMENT_NOT_FILE') throw error
    throw recordingError('REMUX_FAILED', tr('錄影串接失敗：{stderr}', { stderr: stderr.toString('utf8') || String(error) }))
  }
}

/** Marker indicating live detection stayed healthy until stop (written by live-session). */
export const LIVE_COMPLETE_FILE = 'live-complete.json'

/** Persist finalized.json before library/analysis side effects so recovery does not generate the video twice. */
export async function finalizeSession(dir: string, deps: RecordingDeps, append?: MatchAppender): Promise<string[]> {
  dir = await validateSessionDir(dir)
  // A removal that stopped partway: the outputs were already published, and leftovers may no longer be finalizable.
  // Existence alone decides: a torn sentinel must not turn into a recovery failure.
  if (fs.existsSync(path.join(dir, CLEANUP_FILE))) {
    await removeFinishedSessionDir(dir, deps)
    return []
  }
  const recording = await readOptional<{ backend?: unknown; livePending?: unknown; game?: unknown }>(path.join(dir, 'recording.json'))
  if (recording?.backend === 'obs') return finalizeObsSession(dir, deps, await snapshot(dir, deps.getSettings().postAnalysis))
  const outputDir = path.dirname(path.dirname(dir))
  const markerPath = path.join(dir, 'finalized.json')
  let marker: Finalized | null = null
  try { marker = JSON.parse(await fs.promises.readFile(markerPath, 'utf8')) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  if (marker) {
    const stale = await resumeMatchPart(dir, { cuts: [marker] })
    if (stale === marker.outputPath) {
      // The reserved part was deleted before publication: drop the marker and finalize again from the segments below.
      await unlinkWithRetry(markerPath)
      marker = null
    } else if (await outputLostWithSegments(dir, marker.outputPath, (await recordedEntries(dir)).entries)) {
      await unlinkWithRetry(markerPath)
      marker = null
    }
  }
  if (!marker) {
    const { entries, unindexed, footage } = await recordedEntries(dir)
    // recording.json is written before the recorder starts and init.mp4 before its first segment, so footage missing
    // either is the leftover of a removal interrupted before cleanup.json existed (<= v0.4.8): no video can be cut from it.
    if (unindexed && !(footage && recording && fs.existsSync(path.join(dir, 'init.mp4')))) {
      await removeFinishedSessionDir(dir, deps)
      return []
    }
    if (!entries.length) throw recordingError('INDEX_MISSING', tr('錄影索引遺失或不完整，但仍有錄影片段，已保留工作'))
    if (unindexed) deps.log?.(`index missing, building one video from ${entries.length} segment(s): ${dir}`)
    const config = await snapshot(dir, deps.getSettings().postAnalysis)
    // An interrupted live write may leave an older, non-empty match list. Preserve all available footage instead.
    if (!unindexed && config.mode === 'match' && recording?.livePending !== true && !fs.existsSync(path.join(dir, 'live.json.tmp'))) {
      const live = await readOptional<LiveFile>(path.join(dir, 'live.json'))
      const outputs = await cutMatches(dir, deps, { finishing: true, append })
      // Nothing else can use the copy, and its open file would block removing the work directory.
      await append?.discard()
      const matches = await readOptional<MatchMarker>(path.join(dir, 'matches.json'))
      const detected = liveMatches(live)
      if (detected.length) {
        if (!matches?.cuts.length && !detected.every((_, index) => matches?.skipped?.includes(index))) {
          throw recordingError('NO_MATCH_CUTS', tr('對局沒有可剪出的片段，已保留工作'))
        }
        await removeFinishedSessionDir(dir, deps)
        return outputs
      }
      // Only a healthy completion proves that no-match footage was lobby-only; pruning alone can precede an engine failure.
      if (Array.isArray(live?.matches) && await readOptional(path.join(dir, LIVE_COMPLETE_FILE))) {
        await removeFinishedSessionDir(dir, deps)
        return []
      }
    }
    // Incomplete detection falls through to the available segments below.
    await append?.discard()
    const { present, missing } = await presentEntries(dir, entries)
    if (!present.length) throw recordingError('SEGMENTS_ALL_MISSING', tr('錄影段落檔案全部遺失，無法輸出影片，已保留工作'))
    // Drop a part left by an attempt that crashed before its marker was written.
    await resumeMatchPart(dir, { cuts: [] })
    const { output, part } = await reserveOutput(outputDir, outputBase(config.startedAt, config.game), config.startedAt)
    const pending = path.join(dir, 'match-part.json')
    let recorded = false
    try {
      // Same order as per-match cuts: persist the reservation and marker before publication, so recovery finishes it instead of remuxing again.
      await writeJson(pending, { output, part })
      await remux(deps.ffmpegPath, segmentPaths(dir, present), part, config)
      await fs.promises.access(output).then(() => {
        throw recordingError('OUTPUT_EXISTS', tr('輸出影片已存在：{output}', { output }))
      }, (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
      // Live events cannot be placed without a timeline, so an unindexed output is left to full analysis.
      marker = { outputPath: output, postAnalysis: config.postAnalysis, analysisQueued: false, liveCached: unindexed }
      await writeJson(markerPath, marker)
      recorded = true
      await publishRecordingPart(part, output)
      await unlinkWithRetry(pending)
      reportMissing(deps, missing, output)
    } catch (error) {
      if (!recorded) {
        await fs.promises.unlink(part).catch(() => {})
        await fs.promises.unlink(pending).catch(() => {})
      }
      throw error
    }
  }
  // The user deleted the finished output from the library; keeping the session would fail on it at every recovery.
  if (outputWasRemoved(dir, marker.outputPath)) {
    await removeFinishedSessionDir(dir, deps)
    return []
  }
  if (!inOutputDir(marker.outputPath, outputDir) ||
      path.extname(marker.outputPath).toLowerCase() !== '.mp4' ||
      !(await fs.promises.lstat(marker.outputPath)).isFile()) throw recordingError('FINALIZED_OUTPUT_INVALID', tr('已收尾的影片路徑無效或檔案遺失'))
  // Legacy markers store only the output path; recovery adds the file to the library without re-enqueuing analysis.
  if (marker.postAnalysis === undefined) marker.postAnalysis = 'none'
  if (!['none', 'afterExit', 'perMatch'].includes(marker.postAnalysis)) throw recordingError('FINALIZED_ANALYSIS_INVALID', tr('已收尾的分析設定無效'))
  // recording.json outlives the marker, so recovery keeps the game even without a live cache.
  addRecorded(deps, [marker.outputPath], gameOf(recording?.game))
  if (!marker.liveCached) {
      // Live events are best-effort: conversion failure does not block finalization; full or manual analysis can fill them in later.
    try {
      // Align the cache with the first segment actually in the output when leading segments went missing; use the full index if no segment files remain.
      const { present } = await presentEntries(dir, await readIndex(dir))
      const summary = await writeLiveCache(dir, marker.outputPath, deps, present.length ? present : undefined, {
        forceUntrusted: recording?.livePending === true || fs.existsSync(path.join(dir, 'live.json.tmp'))
      })
      if (summary) deps.onLiveAnalysis?.(marker.outputPath, summary)
      // Live results are equivalent to offline analysis, so do not enqueue a full analysis (the user can still reanalyze manually).
      if (summary?.trusted) marker.liveTrusted = true
    } catch (error) {
      console.error('[recording] Failed to convert live events into an analysis cache:', error)
    }
    marker.liveCached = true
    await writeJson(markerPath, marker)
  }
  if (!marker.analysisQueued && marker.postAnalysis !== 'none' && !marker.liveTrusted) {
    deps.enqueueAnalysis(marker.outputPath)
    marker.analysisQueued = true
    await writeJson(markerPath, marker)
  }
  await removeFinishedSessionDir(dir, deps)
  return [marker.outputPath]
}
