import fs from 'fs'
import path from 'path'
import { randomBytes } from 'crypto'
import { EventEmitter } from 'events'
import {
  IDLE_RECORDING_STATUS,
  type LiveState, type LiveUpdate, type RecordingBackend, type RecordingMode, type RecordingService, type RecordingStatus, type RecorderCapabilities, type ObsTestResult,
  type RecordingSettings
} from '../../shared/recording'
import { isSafeLocalDirPath } from '../safe-path'
import { GameWatcher, createGameProcessFinder, createRecorderGameQuery, sameProcess, type GameProcess, type GameQuery } from './game-watcher'
import { ValorantClient, type PresenceEvent } from './valorant-client'
import { DEFAULT_GAME, GAMES, gameProfileDir, gameSceneDir, type GameId } from '../../shared/games'
import { AditorrecClient, RecorderError, type RecorderEvent } from './aditorrec-client'
import { diskFreeBytes, diskLevel } from './disk'
import { probeStorageKind } from './storage-location'
import { readGameAspect } from './game-aspect'
import { MATCH_POST_PAD_SEC, cutMatches, finalizeSession, removeFinishedSessionDir, validateSessionDir, writeJson } from './finalize'
import { MatchAppender } from './match-append'
import { recoverSessions, sessionRoots } from './recovery'
import { LiveSession } from './live-session'
import { ObsClient } from './obs-client'
import { finalizeObsMatches } from './obs-finalize'
import { ObsRecording } from './obs-session'
import { resolveCaptureMethod } from './capture-method'
import type { RecordingDeps, RecordingNoticeKind } from './index'
import { tr } from '../../shared/locale'
import { recordingError } from './errors'
import { recordOutputRemoval } from './removed-output'
import { emitChildDiagnostic, RECORDING_SERVICE_ERRORS } from '../../shared/child-diagnostics'

/** Marker aditorrec puts in no_hw_encoder messages when the NVIDIA driver is too old (IPC contract with recorder/src/encode/mod.rs). */
const NVIDIA_DRIVER_OUTDATED = 'nvidia_driver_outdated'

/** Leads with the driver update hint and keeps the recorder details without its internal prefixes, or returns null for other errors. */
function driverHint(code: string, error: unknown): string | null {
  const message = error instanceof Error ? error.message : String(error)
  if (code !== 'no_hw_encoder' || !message.includes(NVIDIA_DRIVER_OUTDATED)) return null
  // Drop any prefix before the marker (normally no_hw_encoder) so the details start at "The NVIDIA driver supports ...".
  const details = message.slice(message.indexOf(NVIDIA_DRIVER_OUTDATED) + NVIDIA_DRIVER_OUTDATED.length)
    .replace(/^:\s*/, '')
  return tr('NVIDIA 顯示卡驅動版本過舊，無法使用硬體編碼。請更新 NVIDIA 驅動後再試一次；較舊的顯示卡（例如多數 GTX 600/700 系列）已無法安裝所需的驅動版本。詳細資訊：{details}', { details })
}

function unavailableAudioDevice(code: string, error: unknown): boolean {
  if (code !== 'audio_failed') return false
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('0x88890004') || message.includes('Specified audio device not found')
}

function audioDeviceHint(error: unknown): string {
  const details = error instanceof Error ? error.message : String(error)
  return tr('錄影音訊裝置無法使用，已停止自動重試。請在「設定 → 錄影」重新選擇系統聲音裝置或麥克風裝置，再手動開始錄影。詳細資訊：{details}', { details })
}

function windowNotFound(error: unknown): boolean {
  return (error instanceof RecorderError && error.code === 'window_not_found') || String(error).includes('window_not_found:')
}

const RETRY_WINDOW_MS = 10 * 60 * 1000
/** Longest wait for a game window: a recording should start soon after the window appears. */
const WINDOW_RETRY_MAX_MS = 15_000

function recentTimes(times: number[]): number[] {
  return times.filter((time) => Date.now() - time < RETRY_WINDOW_MS)
}

interface ActiveSession {
  pid: number
  game: GameId
  id: string
  dir: string
  outputDir: string
  client: AditorrecClient
  ending: boolean
  warned: boolean
  writes: Promise<void>
  sequences: Set<number>
  live: LiveSession
  mode: RecordingMode
  cuts: Promise<void>
  cutPending: boolean
  cutting: boolean
  failedCuts: Set<number>
  append: MatchAppender
  backend: RecordingBackend
  capture: 'wgc' | 'dda' | 'hook'
  obs: ObsRecording | null
  obsFailed?: boolean
  obsEndAt?: number
  obsTimer?: ReturnType<typeof setTimeout>
  /** Pending attempt to attach OBS after it was unreachable when the session started. */
  obsAttachTimer?: ReturnType<typeof setTimeout>
  obsWork: Promise<void>
  /** aditorrec has reported started (capture has actually begun). */
  captured: boolean
  /** Valorant: match boundaries from the Riot Client's local API. */
  gameClient?: ValorantClient
}

/** After stopping our OBS recording, treat active status during this interval as still stopping. */
const OBS_STOP_GRACE_MS = 30_000
const OBS_ATTACH_MAX_DELAY_MS = 30_000
/** obs-websocket closes with 4000+ codes for protocol and authentication errors, which fail the same way on every attempt. */
const OBS_PROTOCOL_CLOSE_CODE_MIN = 4000

/**
 * True when OBS is not running yet, or is still loading, and nothing was started, so a later attempt can succeed.
 * A rejected password, a protocol error, or a failure after StartRecord was sent would fail the same way again.
 */
export function obsUnreachable(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return (typeof code === 'number' && code < OBS_PROTOCOL_CLOSE_CODE_MIN) || code === 'OBS_TIMEOUT' || code === 'OBS_NOT_READY'
}
/**
 * Delay capture after Apex launches while Aditor is running. During startup the game creates its window, switches to
 * fullscreen, and loads its anti-cheat driver; capturing or creating devices at that point is
 * most likely to trigger driver issues, and the intro does not need to be recorded anyway.
 * A game already running when Aditor starts is past that phase and starts without the delay.
 */
const GAME_START_DELAY_MS = 20_000
/** Failed game queries in a row, with no game known, before analysis stops waiting for the game to exit. */
const POLL_FAILURES_BEFORE_ANALYSIS = 3

function sessionId(): string {
  const date = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-${randomBytes(2).toString('hex')}`
}

/** Crop the profile capture rects, which contain the HUD regions for every game aspect; older profiles have only the 16:9 ROIs. */
export async function readFrames(profileDir: string, game: GameId = DEFAULT_GAME): Promise<object> {
  let text: string
  try { text = await fs.promises.readFile(path.join(profileDir, 'profile.json'), 'utf8') }
  catch (error) {
    // Games without shipped templates are detected but cannot be recorded yet.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && game !== DEFAULT_GAME) {
      throw new RecorderError('profile_invalid', tr('尚未支援 {game} 的錄影範本', { game: GAMES[game].displayName }))
    }
    // Apex templates ship with the app, so a missing file means a damaged install; retrying cannot bring it back.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new RecorderError('profile_invalid', tr('錄影範本檔案遺失，請重新安裝 Aditor'))
    throw error
  }
  const profile = JSON.parse(text)
  const roi = (value: unknown): value is number[] => Array.isArray(value) && value.length === 4 &&
    value.every((n) => Number.isInteger(n) && n >= 0) && value[2] > 0 && value[3] > 0 &&
    value[0] + value[2] <= 1920 && value[1] + value[3] <= 1080
  const banner = profile.capture_rois ? profile.capture_rois.banner : profile.banner_roi
  const spec = profile.capture_rois ? profile.capture_rois.spec : profile.spec_roi
  if (!roi(banner) || !roi(spec)) throw new RecorderError('profile_invalid', tr('錄影範本的 ROI 無效'))
  const killfeed = profile.capture_rois?.killfeed
  if (killfeed !== undefined && !roi(killfeed)) throw new RecorderError('profile_invalid', tr('錄影範本的 ROI 無效'))
  return { banner, spec, base: [1920, 1080], ...(killfeed === undefined ? {} : { killfeed }) }
}

export class RecordingSessionService implements RecordingService {
  private state: RecordingStatus = { ...IDLE_RECORDING_STATUS }
  private events = new EventEmitter()
  private watcher: GameWatcher<GameProcess>
  private readonly gameQuery: GameQuery
  private pollGame: () => Promise<GameProcess | null>
  private running = false
  private gamePid: number | null = null
  /** Game of gamePid; keeps the last game after it exits. */
  private game: GameId = DEFAULT_GAME
  /** Whether this run already said per-match mode is unavailable for the current game. */
  private matchModeNoticed = false
  private active: ActiveSession | null = null
  private operations: Promise<void> = Promise.resolve()
  private recovery: Promise<void> = Promise.resolve()
  private pollWarning = false
  /** Consecutive failed game queries; analysis fails open after a few while no game is known. */
  private pollFailures = 0
  private blocked = false
  private manualStopped = false
  private restartTimes: number[] = []
  private windowRetryTimes: number[] = []
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private diskTimer: ReturnType<typeof setInterval> | null = null
  private statusTimer: ReturnType<typeof setTimeout> | null = null
  private capabilityRequests = new Set<AditorrecClient>()
  private pendingObs = new Map<string, ActiveSession>()
  /** Epoch time when this app last stopped an OBS recording (ms). */
  private obsStoppedAt = 0
  private builtinFallbackPid: number | null = null
  private hookFallbackPid: number | null = null
  private ddaFallbackPid: number | null = null
  /** Time when the current PID was first confirmed. */
  private pidSeenAt = 0
  /** True until the first successful poll after start; a game already running then is past its startup phase. */
  private firstPoll = true
  /** Last logged reason a detected game is not being recorded, so each reason is logged once. */
  private skipReason: string | null = null
  /** Output folders already checked for cloud or network storage during this run. */
  private storageChecked = new Set<string>()

  constructor(private deps: RecordingDeps) {
    this.gameQuery = createRecorderGameQuery(() => new AditorrecClient(this.deps.recorderCommand, this.deps.onDiagnostic))
    this.pollGame = createGameProcessFinder(this.gameQuery.find)
    this.watcher = new GameWatcher<GameProcess>(() => this.findGame(this.pollGame, false), deps.pollMs ?? 3000,
      (found) => {
        this.pollWarning = false
        this.pollFailures = 0
        this.deps.onGameRunning?.(found !== null)
        const pid = found?.pid ?? null
        const exited = this.gamePid !== null && pid === null
        if (!sameProcess(found, this.current())) {
          this.manualStopped = false
          this.builtinFallbackPid = null
          this.hookFallbackPid = null
          this.ddaFallbackPid = null
          this.resetRetries()
          this.pidSeenAt = this.firstPoll ? -Infinity : Date.now()
          this.skipReason = null
          this.log(`${found?.game ?? this.game} pid ${pid ?? 'none'}`)
        }
        this.firstPoll = false
        this.gamePid = pid
        if (found) this.game = found.game
        if (exited && this.deps.getSettings().openOnGameExit) this.deps.onGameExit?.()
        void this.serialize(async () => {
          if (!this.running) return
          // Several polls may accumulate while starting or finalizing; use only the latest PID.
          if (this.active && (this.active.pid !== this.gamePid || this.active.game !== this.game)) await this.finish()
          await this.autoStart()
        })
      }, (error) => {
        // Startup presence is unknown after a failed first query, so a game found later gets the launch delay.
        this.firstPoll = false
        // Fail open while no game is known, or a persistently failing query would hold analysis forever.
        ++this.pollFailures
        if (this.pollFailures >= POLL_FAILURES_BEFORE_ANALYSIS && this.gamePid === null) this.deps.onGameRunning?.(false)
        // A lone failed poll (tasklist exiting 0xC0000142 twice in a row) recovers on the next poll; report only a lasting streak, once.
        if (this.pollFailures === POLL_FAILURES_BEFORE_ANALYSIS) this.reportFailure('game_query_failed', error)
        if (!this.pollWarning) this.notice('error', tr('無法偵測遊戲程序：{error}', { error: String(error) }))
        this.pollWarning = true
      }, sameProcess)
  }

  private async findGame(find = this.gameQuery.find, report = true): Promise<GameProcess | null> {
    const { findGame, findApexPid } = this.deps
    try {
      if (findGame) return await findGame()
      if (findApexPid) { const pid = await findApexPid(); return pid ? { game: 'apex', pid } : null }
      return await find()
    } catch (error) {
      if (report) this.reportFailure('game_query_failed', error)
      throw error
    }
  }

  private current(): GameProcess | null {
    return this.gamePid === null ? null : { game: this.game, pid: this.gamePid }
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.firstPoll = true
    this.pollGame = createGameProcessFinder(this.gameQuery.find)
    this.recovery = this.serialize(() => recoverSessions(this.deps,
      (paths) => this.finalized(paths),
      (error) => {
        this.reportFailure('recovery_failed', error)
        this.fail('recovery_failed', tr('錄影補收尾失敗：{error}', { error: String(error) }))
      },
      () => !this.running))
    this.watcher.start()
  }

  async stop(): Promise<void> {
    this.running = false
    this.watcher.stop()
    await this.gameQuery.close()
    this.cancelRetry()
    this.clearDiskTimer()
    // Allow cancellation during startup handshakes so app shutdown does not wait for the full startup timeout.
    if (this.state.phase === 'starting') await this.active?.client.close()
    await Promise.all([...this.capabilityRequests].map((client) => client.close()))
    await this.serialize(() => this.finish())
    for (const session of this.pendingObs.values()) await session.obs?.close()
    this.pendingObs.clear()
    if (this.statusTimer) clearTimeout(this.statusTimer)
    this.statusTimer = null
  }

  async startManual(): Promise<boolean> {
    await this.recovery
    return this.serialize(async () => {
      if (!this.running) return false
      if (this.active) return this.state.phase === 'recording'
      const found = await this.findGame()
      if (!found || !this.running) return false
      this.deps.onGameRunning?.(true)
      const { pid } = found
      if (!sameProcess(found, this.current())) {
        this.builtinFallbackPid = null
        this.hookFallbackPid = null
        this.ddaFallbackPid = null
      }
      this.gamePid = pid
      this.game = found.game
      this.manualStopped = false
      this.resetRetries()
      return this.begin(pid)
    })
  }

  async stopManual(): Promise<void> {
    this.manualStopped = true
    this.cancelRetry()
    if (this.state.phase === 'starting') await this.active?.client.close()
    await this.serialize(() => this.finish())
  }

  setPaused(paused: boolean): void {
    this.update({ paused })
    if (paused) this.cancelRetry()
    else void this.serialize(async () => {
      await this.autoStart()
    })
  }

  status(): RecordingStatus {
    return Object.freeze({ ...this.state, error: this.state.error ? Object.freeze({ ...this.state.error }) : null })
  }

  noteOutputRemoval(videoPath: string): void {
    for (const session of [this.active, ...this.pendingObs.values()]) {
      if (session) recordOutputRemoval(session.dir, videoPath)
    }
    // Sessions kept for recovery need the marker too, or their next finalization fails on the deleted output forever.
    // Mark every session recovery can reach (OBS files live outside the output folder); an unrelated session ignores it.
    for (const root of [path.dirname(path.dirname(videoPath)), ...sessionRoots(this.deps)]) {
      const sessions = path.join(root, '.sessions')
      let entries: fs.Dirent[]
      try { entries = fs.readdirSync(sessions, { withFileTypes: true }) } catch { continue }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue
        try { recordOutputRemoval(path.join(sessions, entry.name), videoPath) }
        catch (error) { console.error('[recording] Failed to record output removal for a kept session:', error) }
      }
    }
  }

  async capabilities(): Promise<RecorderCapabilities | null> {
    const client = new AditorrecClient(this.deps.recorderCommand, this.deps.onDiagnostic)
    this.capabilityRequests.add(client)
    try { return { ...await client.hello(), autoCaptureMethod: resolveCaptureMethod('auto', this.deps.borderlessCapture) } }
    catch { return null }
    finally {
      await client.close()
      this.capabilityRequests.delete(client)
    }
  }

  async testObs(): Promise<ObsTestResult> {
    const client = new ObsClient()
    const settings = this.deps.getSettings()
    try {
      await client.connect(settings.obsHost, settings.obsPort, this.deps.getObsPassword?.())
      return { ok: true, ...await client.version() }
    } catch (error) { return { ok: false, error: (error as Error).message } }
    finally { await client.close() }
  }

  onStatus(listener: (s: RecordingStatus) => void): () => void {
    this.events.on('status', listener)
    return () => { this.events.off('status', listener) }
  }

  onFinalized(listener: (paths: string[]) => void): () => void {
    this.events.on('finalized', listener)
    return () => { this.events.off('finalized', listener) }
  }

  async live(): Promise<LiveState | null> {
    return this.active ? this.active.live.state() : null
  }

  async readInit(sessionId: string): Promise<Uint8Array> {
    return this.liveFor(sessionId).readInit()
  }

  async readSegment(sessionId: string, seq: number): Promise<Uint8Array> {
    return this.liveFor(sessionId).readSegment(seq)
  }

  onLive(listener: (update: LiveUpdate) => void): () => void {
    this.events.on('live', listener)
    return () => { this.events.off('live', listener) }
  }

  /** Allow only the current recording session, including finalization while its directory still exists. */
  private liveFor(sessionId: string): LiveSession {
    if (!this.active || this.active.id !== sessionId) throw recordingError('SESSION_NOT_ACTIVE', tr('錄影工作不存在或已收尾'))
    return this.active.live
  }

  private createLive(id: string, dir: string, aspect: string | null, game: GameId): LiveSession {
    const live = new LiveSession({
      sessionId: id, dir, command: this.deps.liveEngineCommand, profileDir: gameProfileDir(this.deps.profileDir, game),
      sceneDir: game === DEFAULT_GAME ? this.deps.sceneDir : gameSceneDir(this.deps.profileDir, game), aspect, game,
      restartBaseMs: this.deps.liveRestartBaseMs,
      onDiagnostic: this.deps.onDiagnostic,
      recordEvent: (event) => { if (this.active?.live === live) this.recordEvent(this.active, event) },
      notice: (message) => this.notice('error', message)
    })
    live.on('update', (update: LiveUpdate) => { if (this.active?.live === live) this.events.emit('live', update) })
    live.on('stats', () => {
      if (this.active?.live === live) this.update({ kills: live.kills(), matchIndex: live.matchIndex() })
    })
    live.on('match', (ev: 'match_start' | 'match_end' | 'match_pending' | 'match_cancel', index: number, time: number) => {
      if (this.active?.live !== live) return
      if (ev === 'match_start') this.notice('matchStart', tr('第 {index} 局開始', { index }))
      else if (ev === 'match_end') this.notice('matchEnd', tr('第 {index} 局結束（計入擊殺 {kills}）', { index, kills: live.kills() }))
      const session = this.active
      if (session.obs?.perMatch && !session.ending && !session.obsFailed) {
        if (session.obsTimer) clearTimeout(session.obsTimer)
        session.obsTimer = undefined
        if (ev === 'match_start' || ev === 'match_pending') {
          session.obsEndAt = undefined
          this.queueObs(session, async () => {
            if (session.obsFailed) return
            const current = session.obs!.matches.at(-1)
            if (ev === 'match_start' && current?.confirmed === false && !current.cancelled && session.obs!.recording) {
              current.confirmed = true
              await session.obs!.save()
              return
            }
            await this.stopObsMatch(session)
            try { await session.obs!.startMatch(index, ev === 'match_start'); this.update({ obsRecording: true }) }
            catch (error) {
              session.obsFailed = true
              this.reportFailure('obs_match_failed', error)
              this.notice('warning', tr('OBS 無法開始逐局錄影：{error}', { error: String(error) }))
              // Recreate the capture session so the built-in encoder starts on a new timeline.
              const fallback = this.deps.getSettings().obsFallbackBuiltin
              if (fallback) {
                this.builtinFallbackPid = session.pid
                void this.serialize(async () => {
                  if (await this.finish() && this.running && this.gamePid && !this.manualStopped && !this.state.paused) {
                    await this.begin(this.gamePid, true)
                  }
                })
              } else {
                await session.obs!.close()
                session.obs = null
                this.update({ obsRecording: false, detectionOnly: true })
              }
            }
          })
        } else if (ev === 'match_cancel') {
          session.obsEndAt = undefined
          this.queueObs(session, async () => {
            if (session.obsFailed || !session.obs) return
            const current = session.obs.matches.at(-1)
            if (!current || current.confirmed !== false || current.cancelled) return
            current.cancelled = true
            await session.obs!.save()
            await this.stopObsMatch(session)
            this.notice('matchCancel', tr('倒數後未開局，已停止 OBS 錄影（檔案保留於 OBS 資料夾）'))
          })
        } else {
          const delay = Math.max(0, session.obs.meta.captureStartedAt + time * 1000 + (this.deps.obsMatchPostPadMs ?? MATCH_POST_PAD_SEC * 1000) - Date.now())
          session.obsEndAt = Date.now() + delay
          session.obsTimer = setTimeout(() => {
            session.obsTimer = undefined
            this.queueObs(session, () => this.stopObsMatch(session))
          }, delay)
        }
      }
      if (ev === 'match_start' || ev === 'match_end') this.scheduleCuts(session)
    })
    return live
  }

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = this.operations.then(action)
    this.operations = result.then(() => {}, (error) => this.fail('internal', String(error)))
    return result
  }

  /** Runs on every poll and on resume, so a game still in its startup delay starts on the first poll after the delay. */
  private async autoStart(): Promise<void> {
    if (!this.running || this.gamePid === null || this.active) return
    const reason = this.autoStartBlocker()
    if (!reason) {
      this.skipReason = null
      await this.begin(this.gamePid)
      return
    }
    if (reason === this.skipReason) return
    this.skipReason = reason
    this.log(`auto-start skipped: ${reason}`)
  }

  private autoStartBlocker(): string | null {
    if (this.state.paused) return 'paused'
    if (this.manualStopped) return 'manual stop'
    if (this.blocked) return 'blocked after failure'
    if (this.retryTimer) return 'retry pending'
    if (!this.deps.getSettings().autoRecord) return 'auto record disabled'
    if (Date.now() - this.pidSeenAt < (this.deps.gameStartDelayMs ?? GAME_START_DELAY_MS)) return 'waiting for game start delay'
    return null
  }

  private async begin(pid: number, builtin = false): Promise<boolean> {
    const settings = { ...this.deps.getSettings() }
    if (builtin || this.builtinFallbackPid === pid) settings.backend = 'builtin'
    let capture = settings.backend === 'obs' || (settings.captureMethod === 'hook' && (this.hookFallbackPid === pid || !this.deps.obsHookDir))
      ? 'dda' : resolveCaptureMethod(settings.captureMethod, this.deps.borderlessCapture)
    if (capture === 'dda' && this.ddaFallbackPid === pid) capture = 'wgc'
    const game = this.game
    // Valorant's match boundaries come from the Riot Client; Apex detection finds its own.
    const gameClient = game === 'valorant' ? (this.deps.createValorantClient ?? (() => new ValorantClient()))() : undefined
    const clientReachable = gameClient ? await gameClient.probe() : false
    if (game !== DEFAULT_GAME && settings.mode === 'match' && !clientReachable) {
      // Per-match cutting needs match events. Without them a healthy session with no match would be pruned and
      // discarded as lobby time, so record the whole session instead.
      settings.mode = 'session'
      if (!this.matchModeNoticed) {
        this.matchModeNoticed = true
        this.notice('warning', tr('{game} 尚不支援逐局分割，本次整段錄成一個檔', { game: GAMES[game].displayName }))
      }
    }
    this.log(`begin pid=${pid}${game === DEFAULT_GAME ? '' : ` game=${game}`} backend=${settings.backend} capture=${capture}`)
    const outputDir = settings.outputDir ?? this.deps.getWatchFolders()[0] ?? this.deps.defaultOutputDir
    this.update({ ...IDLE_RECORDING_STATUS, paused: this.state.paused, phase: 'starting' })
    let session: ActiveSession | null = null
    try {
      if (!isSafeLocalDirPath(outputDir)) throw new RecorderError('output_invalid', tr('錄影資料夾必須是本機絕對路徑'))
      await fs.promises.mkdir(outputDir, { recursive: true })
      const free = await diskFreeBytes(outputDir)
      this.update({ diskFreeBytes: free })
      this.warnStorage(outputDir)
      if (diskLevel(free, settings) === 'stop') throw new RecorderError('disk_full', tr('磁碟剩餘空間低於停止門檻，無法開始錄影'))
      const frames = await readFrames(gameProfileDir(this.deps.profileDir, game), game)
      const gameAspect = await (this.deps.readGameAspect ?? readGameAspect)(game)
      this.log(`game aspect ${gameAspect ?? 'unknown'}`)
      const id = sessionId()
      const root = path.join(outputDir, '.sessions')
      await fs.promises.mkdir(root, { recursive: true })
      if ((await fs.promises.lstat(root)).isSymbolicLink()) throw new RecorderError('output_invalid', tr('錄影工作目錄不可使用連結'))
      const dir = path.join(root, id)
      await fs.promises.mkdir(dir)
      await validateSessionDir(dir)
      const startedAt = Date.now()
      const writeSnapshot = (): Promise<void> => writeJson(path.join(dir, 'recording.json'), {
        startedAt, postAnalysis: settings.postAnalysis, mode: settings.mode, backend: session?.backend ?? settings.backend, gameAspect, game,
        livePending: true
      })
      await writeSnapshot()
      const client = new AditorrecClient(this.deps.recorderCommand, this.deps.onDiagnostic)
      const live = this.createLive(id, dir, gameAspect, game)
      session = { pid, game, id, dir, outputDir, client, ending: false, warned: false, writes: Promise.resolve(), sequences: new Set(), live,
        mode: settings.mode, cuts: Promise.resolve(), cutPending: false, cutting: false, failedCuts: new Set(), append: new MatchAppender(dir, this.deps.ffmpegPath, (message) => this.log(message)), backend: settings.backend, capture, obs: null, obsWork: Promise.resolve(), captured: false,
        ...(clientReachable && gameClient ? { gameClient } : {}) }
      if (clientReachable && gameClient) {
        gameClient.on('event', (ev: PresenceEvent) => {
          if ((ev.type === 'match_start' || ev.type === 'match_end') && this.active === session && !session!.ending) session!.live.clientMatch(ev.type, ev.at)
        })
        gameClient.on('unavailable', (error: Error) => {
          this.log(`riot client unavailable: ${error.message}`)
          // A match_start may be missed while the client is down; keep the footage instead of pruning it as lobby time.
          if (this.active === session && !session!.ending) session!.live.distrust()
        })
        gameClient.start()
      }
      this.active = session
      this.update({ sessionId: id, startedAt, backend: settings.backend })
      const current = session
      client.on('event', (event: RecorderEvent) => this.onEvent(current, event))
      client.on('crash', (error: Error) => {
        if (this.active === current && !current.ending) void this.serialize(() => this.crashed(current, error))
      })
      if (settings.backend === 'obs') {
        try {
          await this.attachObs(current, settings)
        } catch (error) {
          // OBS not open yet is a user state, not a failure; the reattach loop treats it the same way.
          if (!obsUnreachable(error)) this.reportFailure('obs_start_failed', error)
          const retry = !settings.obsFallbackBuiltin && obsUnreachable(error)
          this.notice('warning', tr('{message}；{fallback}', { message: (error as Error).message, fallback: settings.obsFallbackBuiltin ? tr('本次改用內建錄影器')
            : retry ? tr('先執行即時偵測，OBS 開啟後會自動接上') : tr('本次僅執行即時偵測') }))
          if (settings.obsFallbackBuiltin) current.backend = 'builtin'
          else await writeJson(path.join(dir, 'obs.json'), { recordStartedAt: startedAt, captureStartedAt: startedAt, adopted: false })
          if (retry) this.scheduleObsAttach(current, settings)
          this.update({ backend: current.backend, detectionOnly: !settings.obsFallbackBuiltin })
          await writeSnapshot()
        }
      }
      await client.ping()
      if (!this.running || this.manualStopped || this.gamePid !== pid || this.game !== game) throw new RecorderError('cancelled', tr('錄影啟動已取消'))
      await client.startRecording({ pid, session_dir: dir, session_id: id,
        encode: current.backend === 'obs' ? null : { codec: settings.codec, gpu: settings.gpu, encoder: settings.encoder, fps: settings.fps, height: settings.height, bitrate_kbps: settings.bitrateKbps,
          preset: settings.preset, aspect: settings.forceAspect ? settings.aspectMode : 'native' },
        audio: current.backend === 'obs' ? null : { render: settings.renderDevice, capture: settings.captureDevice, mic_gain: settings.micGain, mic_enabled: settings.micEnabled,
          render_enabled: settings.systemAudioEnabled, render_gain: settings.systemGain, render_source: settings.gameAudioOnly ? 'game' : 'device',
          // Aditor's preview playback would otherwise be re-recorded and pile up in system audio.
          exclude_pid: process.pid, mic_mono: settings.micMono }, frames,
        capture, ...(capture === 'hook' ? { hook_dir: this.deps.obsHookDir } : {}), capture_cursor: settings.captureCursor })
      await current.writes
      if (this.active !== current || current.ending) return false
      await this.checkDisk(current)
      if (!current.ending) {
        this.diskTimer = setInterval(() => {
          void this.serialize(() => this.checkDisk(current))
        }, 30000)
        this.diskTimer.unref()
      }
      return this.state.phase === 'recording'
    } catch (error) {
      if (session && this.active === session) {
        session.ending = true
        await session.client.close()
        if (!await this.finish()) return false
      }
      const code = error instanceof RecorderError ? error.code : 'recording_start_failed'
      if (!this.running || this.manualStopped || code === 'cancelled') { this.idle(); return false }
      const hookReason = this.hookUnavailableReason(code, error)
      if (hookReason !== null && this.hookFallbackPid !== pid && this.gamePid === pid) {
        this.hookFallbackPid = pid
        this.log(`hook fallback pid=${pid} reason=${hookReason}`)
        this.notice('warning', tr('Hook擷取無法使用，本次改用螢幕擷取（DDA）：{reason}', { reason: hookReason }))
        return this.begin(pid, builtin)
      }
      if (capture === 'dda' && code === 'dda_unsupported' && this.ddaFallbackPid !== pid && this.gamePid === pid) {
        this.ddaFallbackPid = pid
        this.log(`dda fallback pid=${pid}`)
        this.notice('warning', tr('螢幕擷取（DDA）無法在此系統使用，本次改用視窗擷取（WGC）'))
        return this.begin(pid, builtin)
      }
      if (windowNotFound(error) || code === 'dda_adapter_changed') {
        // The game window is not there while the game starts or closes, or it just moved to another GPU's monitor;
        // retry until the watcher sees the process exit.
        this.log(`game window unavailable pid=${pid}: ${String(error)}`)
        this.idle()
        this.scheduleWindowRetry()
        return false
      }
      const audioUnavailable = unavailableAudioDevice(code, error)
      // RecorderError failures are already reported by the recorder client or are expected user/environment conditions.
      if (!(error instanceof RecorderError)) this.reportFailure('recording_start_failed', error)
      this.fail(code, audioUnavailable ? audioDeviceHint(error) : driverHint(code, error) ?? tr('無法開始錄影：{error}', { error: String(error) }))
      if (audioUnavailable || code === 'no_hw_encoder' || code === 'disk_full' || code === 'profile_invalid' || code === 'output_invalid') this.blocked = true
      else this.scheduleRestart()
      return false
    }
  }

  private onEvent(session: ActiveSession, event: RecorderEvent): void {
    if (this.active !== session) return
    switch (event.ev) {
      case 'started':
        if (session.ending) return
        if ((session.backend !== 'obs' && typeof event.encoder !== 'string') || !Number.isSafeInteger(event.width) || Number(event.width) <= 0 ||
            !Number.isSafeInteger(event.height) || Number(event.height) <= 0) return
        this.log(`capture started ${String(event.width)}x${String(event.height)} encoder=${String(event.encoder ?? 'none')}`)
        this.update({ phase: 'recording', encoder: typeof event.encoder === 'string' ? event.encoder : null, width: Number(event.width), height: Number(event.height), error: null })
        session.captured = true
        if (session.obs) {
          const now = Date.now()
          session.writes = session.writes.then(() => session.obs!.captureStarted(now))
          void session.writes.catch(() => {})
        }
        if (typeof event.shm === 'string' && event.shm.length > 0 && event.shm.length <= 256) {
          session.live.startEngine(event.shm, Number(event.width), Number(event.height))
        }
        break
      case 'segment':
        if (typeof event.seq === 'number' && Number.isSafeInteger(event.seq) && event.seq > 0 &&
            typeof event.pts === 'number' && Number.isFinite(event.pts) && event.pts >= 0 &&
            typeof event.dur === 'number' && Number.isFinite(event.dur) && event.dur > 0) {
          session.sequences.add(event.seq)
          session.live.addSegment({ seq: event.seq, pts: event.pts, dur: event.dur })
          this.scheduleCuts(session)
          // Segments update only the snapshot; publish with five-second stats or phase changes to avoid one IPC per segment.
          this.update({ segments: session.sequences.size, durationSec: Math.max(this.state.durationSec, event.pts + event.dur) }, false)
        }
        break
      case 'stats':
        if (session.backend === 'obs' && this.state.startedAt) this.update({ durationSec: (Date.now() - this.state.startedAt) / 1000 }, false)
        if (typeof event.dropped === 'number' && Number.isSafeInteger(event.dropped) && event.dropped >= 0) this.update({ droppedFrames: event.dropped })
        break
      case 'window_lost':
      case 'window_found':
        this.recordEvent(session, event)
        break
      case 'error':
        if (!session.ending) {
          const error = new RecorderError(String(event.code), String(event.message))
          void this.serialize(() => this.crashed(session, error))
        }
        break
      case 'warning':
        if (!session.ending && typeof event.message === 'string') this.notice('warning', event.message)
        break
      case 'stopped':
        if (!session.ending) void this.serialize(() => this.crashed(session,
          new RecorderError('recorder_stopped', tr('錄影意外停止：{reason}', { reason: String(event.reason) }))))
        break
    }
  }

  /** Separate from the recording control queue; coalesce notices during clipping and wait for the current clip before finalizing on stop. */
  private scheduleCuts(session: ActiveSession): void {
    if (session.backend === 'obs' || session.mode !== 'match' || session.ending) return
    session.cutPending = true
    if (session.cutting) return
    session.cutting = true
    const onError = (error: unknown): void => {
      this.reportFailure('clip_failed', error)
      this.notice('error', tr('逐局剪檔失敗，錄影繼續，收尾時將重試：{error}', { error: String(error) }))
    }
    session.cuts = (async () => {
      while (session.cutPending && !session.ending) {
        session.cutPending = false
        await session.live.flush()
        await session.live.prune()
        await cutMatches(session.dir, this.deps, {
          failed: session.failedCuts, append: session.append, onCut: (outputPath) => this.finalized([outputPath]), onError
        })
      }
    })().catch(onError).finally(() => { session.cutting = false })
  }

  /** Connect to OBS and start (or adopt) its recording; `session.obs` is only set once OBS is ready. */
  private async attachObs(session: ActiveSession, settings: RecordingSettings): Promise<void> {
    // Use the same handling for decryption and connection errors; never include the password in the settings snapshot.
    const obs = new ObsRecording(session.dir, settings, this.deps.getObsPassword?.(), (message) => this.notice('warning', message), this.deps.obsReconnectBaseMs)
    try { await obs.start(this.obsStoppedAt + (this.deps.obsStopGraceMs ?? OBS_STOP_GRACE_MS)) }
    catch (error) { await obs.close(); throw error }
    session.obs = obs
    this.update({ obsRecording: obs.recording })
    obs.on('stopped', () => {
      if (this.active === session && !session.ending) this.update(obs.perMatch ? { obsRecording: false } : { detectionOnly: true })
      if (obs.perMatch && !session.ending) this.queueObs(session, () => this.completeObsMatches(session))
      if (this.pendingObs.has(session.id)) void this.serialize(() => this.finishPendingObs(session))
      else if (this.active === session && !session.ending && obs.meta.adopted && obs.meta.outputPath) {
        this.manualStopped = true
        void this.serialize(() => this.finish())
      }
    })
  }

  /** OBS was not running when the game started: keep live detection and attach OBS as soon as it can be reached. */
  private scheduleObsAttach(session: ActiveSession, settings: RecordingSettings, attempt = 0): void {
    const delay = Math.min(OBS_ATTACH_MAX_DELAY_MS, (this.deps.obsReconnectBaseMs ?? 1000) * 2 ** Math.min(attempt, 5))
    session.obsAttachTimer = setTimeout(() => {
      session.obsAttachTimer = undefined
      void this.serialize(async () => {
        if (this.active !== session || session.ending || !this.running || this.manualStopped) return
        // The user may fix the OBS address after the start notice; keep the session's mode, which begin() may have changed.
        const { obsHost, obsPort } = this.deps.getSettings()
        try { await this.attachObs(session, { ...settings, obsHost, obsPort }) }
        catch (error) {
          if (obsUnreachable(error)) this.scheduleObsAttach(session, settings, attempt + 1)
          else {
            this.reportFailure('obs_start_failed', error)
            this.notice('warning', tr('{message}；{fallback}', { message: (error as Error).message, fallback: tr('本次僅執行即時偵測') }))
          }
          return
        }
        const obs = session.obs!
        // Capture already began, so the 'started' event will not align OBS; read the capture start from session.json now.
        if (session.captured) {
          session.writes = session.writes.then(() => obs.captureStarted(Date.now()))
          void session.writes.catch(() => {})
        }
        this.update({ detectionOnly: false })
        this.notice('warning', obs.perMatch ? tr('OBS 已連線，將從下一局開始錄影') : obs.meta.adopted ? tr('OBS 已連線，沿用 OBS 目前的錄影') : tr('OBS 已連線，開始錄影'))
      })
    }, delay)
    session.obsAttachTimer.unref()
  }

  private queueObs(session: ActiveSession, action: () => Promise<void>): void {
    session.obsWork = session.obsWork.then(action).catch((error) => {
      this.reportFailure('obs_match_failed', error)
      this.notice('error', tr('OBS 逐局錄影處理失敗，已保留工作：{error}', { error: String(error) }))
    })
  }

  private async stopObsMatch(session: ActiveSession): Promise<void> {
    const obs = session.obs
    if (!obs?.perMatch || !obs.recording) return
    const current = obs.matches.at(-1)
    if (current?.confirmed === false) { current.cancelled = true; await obs.save() }
    if (!await obs.stop()) throw recordingError('OBS_NOT_STOPPED', tr('OBS 尚未停止錄影'))
    this.update({ obsRecording: false })
    await this.completeObsMatches(session)
  }

  private async completeObsMatches(session: ActiveSession): Promise<void> {
    const obs = session.obs
    if (!obs?.perMatch) return
    await session.live.flush()
    const config = JSON.parse(await fs.promises.readFile(path.join(session.dir, 'recording.json'), 'utf8'))
    session.cuts = session.cuts.then(async () => {
      const paths = await finalizeObsMatches(session.dir, this.deps, config, obs.matches, false, () => obs.save(), obs.meta)
      if (paths.length) this.finalized(paths)
    }).catch((error) => {
      this.reportFailure('obs_import_failed', error)
      this.notice('error', tr('OBS 逐局影片入庫失敗，收尾時將重試：{error}', { error: String(error) }))
    })
  }

  private hookUnavailableReason(code: string, error: unknown): string | null {
    const message = error instanceof Error ? error.message : String(error)
    if (code !== 'hook_unavailable' && !message.includes('hook_unavailable:')) return null
    return message.replace(/^[\s\S]*?hook_unavailable:\s*/, '').trim() || message
  }

  private async crashed(session: ActiveSession, error: Error): Promise<void> {
    if (this.active !== session || session.ending) return
    this.recordEvent(session, { ev: 'gap', pts: this.state.durationSec, message: error.message })
    const finalized = await this.finish()
    const code = error instanceof RecorderError ? error.code : 'recorder_crashed'
    if (!finalized) return
    if (!this.running) return
    if (windowNotFound(error) || code === 'dda_adapter_changed') {
      this.log(`game window lost pid=${session.pid}: ${error.message}`)
      this.idle()
      this.scheduleWindowRetry()
      return
    }
    const hookReason = this.hookUnavailableReason(code, error)
    if (hookReason !== null && this.hookFallbackPid !== session.pid) {
      this.hookFallbackPid = session.pid
      this.log(`hook fallback pid=${session.pid} reason=${hookReason}`)
      this.notice('warning', tr('Hook擷取無法使用，本次改用螢幕擷取（DDA）：{reason}', { reason: hookReason }))
      if (this.gamePid === session.pid && !this.state.paused && !this.manualStopped) {
        await this.begin(session.pid)
      }
      return
    }
    if (session.capture === 'dda' && code === 'dda_unsupported' && this.ddaFallbackPid !== session.pid) {
      this.ddaFallbackPid = session.pid
      this.log(`dda fallback pid=${session.pid}`)
      this.notice('warning', tr('螢幕擷取（DDA）無法在此系統使用，本次改用視窗擷取（WGC）'))
      if (this.gamePid === session.pid && !this.state.paused && !this.manualStopped) {
        await this.begin(session.pid)
      }
      return
    }
    const audioUnavailable = unavailableAudioDevice(code, error)
    this.fail(code, audioUnavailable ? audioDeviceHint(error) : driverHint(code, error) ?? error.message)
    if (audioUnavailable || code === 'no_hw_encoder') this.blocked = true
    else this.scheduleRestart()
  }

  /** Another game process or an explicit request starts with a clean record. */
  private resetRetries(): void {
    this.blocked = false
    this.restartTimes = []
    this.windowRetryTimes = []
    this.cancelRetry()
  }

  private canRetry(): boolean {
    return this.running && this.gamePid !== null && !this.state.paused && !this.manualStopped
  }

  /** Restart after a recorder failure; gives up after 5 restarts within 10 minutes. */
  private scheduleRestart(): void {
    if (!this.canRetry()) return
    this.restartTimes = recentTimes(this.restartTimes)
    if (this.restartTimes.length >= 5) {
      this.blocked = true
      this.fail('restart_limit', tr('錄影程序在 10 分鐘內已重啟 5 次，已停止重試'))
      return
    }
    this.retryAfter(1000 * 2 ** this.restartTimes.length)
    this.restartTimes.push(Date.now())
  }

  /** A game without a window is normal (starting, closing, changing monitors), so keep trying for as long as the process runs. */
  private scheduleWindowRetry(): void {
    if (!this.canRetry()) return
    this.windowRetryTimes = recentTimes(this.windowRetryTimes)
    this.retryAfter(Math.min(1000 * 2 ** this.windowRetryTimes.length, WINDOW_RETRY_MAX_MS))
    this.windowRetryTimes.push(Date.now())
  }

  private retryAfter(delay: number): void {
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.serialize(async () => {
        if (this.canRetry() && !this.blocked) await this.begin(this.gamePid!)
      })
    }, delay)
    this.retryTimer.unref()
  }

  private async checkDisk(session: ActiveSession): Promise<void> {
    if (this.active !== session || session.ending) return
    try {
      const bytes = await diskFreeBytes(session.outputDir)
      this.update({ diskFreeBytes: bytes })
      const level = diskLevel(bytes, this.deps.getSettings())
      if (level === 'stop') {
        this.blocked = true
        if (await this.finish()) this.fail('disk_full', tr('磁碟剩餘空間低於停止門檻，已停止錄影並收尾'))
      } else if (level === 'warn' && !session.warned) {
        session.warned = true
        this.notice('diskWarn', tr('錄影磁碟剩餘 {gb} GB', { gb: (bytes / 1024 ** 3).toFixed(1) }))
      }
    } catch (error) {
      this.blocked = true
      if (await this.finish()) this.fail('disk_check_failed', tr('無法檢查錄影磁碟，已停止錄影：{error}', { error: String(error) }))
    }
  }

  private async finish(): Promise<boolean> {
    if (this.active) this.log(`finish session=${this.active.id}`)
    const session = this.active
    if (!session) return true
    session.ending = true
    session.gameClient?.stop()
    if (session.obsTimer) clearTimeout(session.obsTimer)
    if (session.obsAttachTimer) clearTimeout(session.obsAttachTimer)
    session.obsAttachTimer = undefined
    await session.obsWork
    this.clearDiskTimer()
    try { await session.client.stop() }
    catch (error) {
      // The recorder already stopped because the game window closed; that is not a stop failure.
      if (windowNotFound(error)) this.log(`stop after window loss: ${String(error)}`)
      else this.notice('error', tr('錄影程序停止失敗，將收尾已完成段落：{error}', { error: String(error) }))
    }
    this.update({ phase: 'finalizing' })
    // Wait for the live engine's final snapshot to be written to live.json before converting it into an analysis cache.
    try {
      await session.live.stop()
      const snapshotFile = path.join(session.dir, 'recording.json')
      const snapshot = JSON.parse(await fs.promises.readFile(snapshotFile, 'utf8'))
      await writeJson(snapshotFile, { ...snapshot, livePending: false })
      await session.writes
      await session.cuts
      if (session.obs && !session.captured) {
        // Capture never started (for example, the game was closing), so there are no aligned detection results.
        // Leave reused recordings alone; stop recordings started by this app without adding an almost-empty OBS file to the library.
        if (!session.obs.meta.adopted) {
          if (!await session.obs.stop()) throw recordingError('OBS_STOP_PENDING', tr('OBS 錄影尚未停止，已保留工作'))
          this.obsStoppedAt = Date.now()
        }
        await session.obs.close()
        // Nothing was recorded: a lock held by antivirus or an indexer must not fail the session; startup recovery retries.
        await removeFinishedSessionDir(session.dir, this.deps)
        this.active = null
        this.idle()
        return true
      }
      if (session.obs?.perMatch && session.obs.recording) {
        const deadline = session.obs.matches.at(-1)?.confirmed === false ? Date.now()
          : session.obsEndAt ?? Date.now() + (this.deps.obsMatchPostPadMs ?? MATCH_POST_PAD_SEC * 1000)
        const delay = Math.max(0, deadline - Date.now())
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
        await this.stopObsMatch(session)
        await session.cuts
      }
      if (session.obs) {
        const ready = await session.obs.stop()
        if (!session.obs.meta.adopted) this.obsStoppedAt = Date.now()
        if (!ready && session.obs.perMatch) throw recordingError('OBS_MATCH_NOT_STOPPED', tr('OBS 逐局錄影尚未停止，已保留工作'))
        if (!ready) {
          this.pendingObs.set(session.id, session)
          this.active = null
          this.idle()
          return true
        }
        await session.obs.close()
      }
      const paths = await finalizeSession(session.dir, this.deps, session.append)
      this.active = null
      this.idle()
      this.events.emit('live', { sessionId: session.id, finalized: [...paths] } satisfies LiveUpdate)
      if (paths.length) this.finalized(paths)
      return true
    } catch (error) {
      // Disconnect OBS and stop recordings started by this app even if event writing or clipping fails.
      this.reportFailure('finalize_failed', error)
      await session.append.discard()
      try { await session.obs?.stop(); await session.obs?.close() }
      catch { this.notice('warning', tr('OBS 收尾連線未完成，請在 OBS 確認錄影狀態')) }
      this.active = null
      this.blocked = true
      this.fail('finalize_failed', tr('錄影收尾失敗，已保留段落供下次重試：{error}', { error: String(error) }))
      return false
    }
  }

  private async finishPendingObs(session: ActiveSession): Promise<void> {
    if (!this.pendingObs.delete(session.id)) return
    try {
      await session.obs?.close()
      const paths = await finalizeSession(session.dir, this.deps)
      this.events.emit('live', { sessionId: session.id, finalized: [...paths] } satisfies LiveUpdate)
      if (paths.length) this.finalized(paths)
    } catch (error) {
      this.reportFailure('finalize_failed', error)
      this.notice('error', tr('OBS 錄影收尾失敗，已保留工作供下次重試：{error}', { error: String(error) }))
    }
  }

  private recordEvent(session: ActiveSession, event: RecorderEvent): void {
    session.writes = session.writes.then(() => fs.promises.appendFile(path.join(session.dir, 'events.jsonl'),
      JSON.stringify({ ...event, wall: new Date().toISOString() }) + '\n'))
    // Attach a rejection handler immediately; finish still checks the original promise and preserves the session directory.
    void session.writes.catch(() => {})
  }

  private finalized(paths: string[]): void {
    this.events.emit('finalized', [...paths])
    this.notice('finalized', tr('已儲存：{paths}', { paths: paths.map((p) => path.basename(p)).join('、') }))
  }

  private update(patch: Partial<RecordingStatus>, publish = true): void {
    this.state = { ...this.state, ...patch }
    if (!publish) return
    if (!this.statusTimer) {
      this.statusTimer = setTimeout(() => {
        this.statusTimer = null
        this.events.emit('status', this.status())
      }, 250)
      this.statusTimer.unref()
    }
  }

  private idle(): void { this.update({ ...IDLE_RECORDING_STATUS, paused: this.state.paused }) }
  private reportFailure(code: keyof typeof RECORDING_SERVICE_ERRORS, error: unknown): void {
    // Never upload command output, OBS credentials or filenames embedded in caught errors.
    const detail = error && typeof error === 'object' ? error as { code?: unknown; signal?: unknown; killed?: unknown; syscall?: unknown } : {}
    emitChildDiagnostic(this.deps.onDiagnostic, {
      component: 'recording-service', code, message: RECORDING_SERVICE_ERRORS[code],
      tags: {
        ...(typeof detail.code === 'string' || typeof detail.code === 'number' ? { error_code: String(detail.code) } : {}),
        // The syscall name (lstat, open, ...) says which file operation failed; the path stays out of telemetry.
        ...(typeof detail.syscall === 'string' && /^[a-z_]{1,24}$/i.test(detail.syscall) ? { syscall: detail.syscall } : {}),
        ...(typeof detail.signal === 'string' ? { signal: detail.signal } : {}),
        ...(typeof detail.killed === 'boolean' ? { killed: String(detail.killed) } : {})
      }
    })
  }
  private fail(code: string, message: string): void {
    this.update({ phase: 'error', error: { code, message } })
    this.notice('error', message)
  }
  private notice(kind: RecordingNoticeKind, message: string): void {
    this.log(`notice ${kind}: ${message}`)
    this.deps.notify(kind, message)
  }
  /** Warn once per folder without delaying capture; sync clients and network drives can move or delay segments and break live playback. */
  private warnStorage(dir: string): void {
    const key = path.resolve(dir).toLowerCase()
    if (this.storageChecked.has(key)) return
    this.storageChecked.add(key)
    void (this.deps.probeStorage ?? probeStorageKind)(dir).then((kind) => {
      if (kind === 'cloud') this.notice('warning', tr('錄影資料夾位於雲端同步資料夾（{dir}），同步程式可能移動或鎖定錄影段落，導致即時預覽失效或影片遺失，建議改用未同步的本機資料夾', { dir }))
      else if (kind === 'network') this.notice('warning', tr('錄影資料夾位於網路磁碟（{dir}），寫入延遲或連線中斷可能導致即時預覽失效或影片遺失，建議改用本機磁碟', { dir }))
    }, (error) => this.log(`storage probe failed: ${String(error)}`))
  }
  private log(message: string): void {
    try { this.deps.log?.(message) } catch { /* A diagnostic logging failure must not affect recording. */ }
  }
  private cancelRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
  }
  private clearDiskTimer(): void {
    if (this.diskTimer) clearInterval(this.diskTimer)
    this.diskTimer = null
  }
}
