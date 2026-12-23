import { isSessionEnding } from '../session-end'
import { checkExecutable } from '../child-spawn'
import { execFile } from 'child_process'
import { GAMES, GAME_IDS, type GameId } from '../../shared/games'
import type { AditorrecClient } from './aditorrec-client'

export interface GameProcess {
  game: GameId
  pid: number
}

export interface GameQuery {
  find(): Promise<GameProcess | null>
  close(): Promise<void>
}

/** Returns the first supported game in `tasklist /FO CSV /NH` output, in listing order. */
export function parseGameProcess(output: string): GameProcess | null {
  for (const line of output.split(/\r?\n/)) {
    const match = /^"([^"]+)","(\d+)"/.exec(line.trim())
    if (!match) continue
    const game = GAME_IDS.find((id) => GAMES[id].process.test(match[1]))
    const pid = Number(match[2])
    if (game && Number.isSafeInteger(pid) && pid > 0 && pid <= 0xffffffff) return { game, pid }
  }
  return null
}

// Exit codes of a tasklist that never ran its query; one retry usually succeeds.
const TRANSIENT_EXIT_CODES = new Set<unknown>([
  // STATUS_DLL_INIT_FAILED: tasklist could not start; seen on idle or low-memory machines even with one query at a time.
  0xC0000142,
  // DBG_TERMINATE_PROCESS: tasklist was terminated from outside, likely by session end or security software; seen in v0.4.6.
  0x40010004
])
const TRANSIENT_RETRY_MS = 500

async function queryGame(game: GameId): Promise<GameProcess | null> {
  try {
    return await runTasklist(game)
  } catch (error) {
    if (!TRANSIENT_EXIT_CODES.has((error as { code?: unknown }).code)) throw error
    await new Promise((resolve) => setTimeout(resolve, TRANSIENT_RETRY_MS))
    return runTasklist(game)
  }
}

function runTasklist(game: GameId): Promise<GameProcess | null> {
  return new Promise((resolve, reject) => {
    checkExecutable('tasklist')
    execFile('tasklist', ['/FO', 'CSV', '/NH', '/FI', `IMAGENAME eq ${GAMES[game].tasklistImageFilter}`],
      { windowsHide: true, timeout: 10000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
        if (error) reject(error)
        else resolve(parseGameProcess(stdout))
      })
  })
}

/**
 * One `tasklist` at a time, in GAME_IDS priority order. Spawning one per game concurrently made
 * tasklist fail with 0xC0000142 (DLL initialization failed) on several machines since v0.4.5.
 */
export async function findGameProcess(): Promise<GameProcess | null> {
  for (const game of GAME_IDS) {
    const match = await queryGame(game)
    if (match) return match
  }
  return null
}

const GAME_IMAGE_PREFIXES = GAME_IDS.map((id) => GAMES[id].imagePrefix)
const RECORDER_QUERY_FAILURE_LIMIT = 3
/** Windows may end the idle recorder at shutdown before it tells Aditor; wait for that message before relaunching. */
export const RECORDER_RELAUNCH_DELAY_MS = 5_000

function pickGameProcess(processes: ReadonlyArray<{ name: string; pid: number }>): GameProcess | null {
  for (const game of GAME_IDS) {
    const match = processes.find((p) =>
      GAMES[game].process.test(p.name) && Number.isSafeInteger(p.pid) && p.pid > 0 && p.pid <= 0xffffffff
    )
    if (match) return { game, pid: match.pid }
  }
  return null
}

/** Queries running game processes through one long-lived recorder client, falling back to tasklist on failure. */
export function createRecorderGameQuery(
  makeClient: () => AditorrecClient,
  fallback: () => Promise<GameProcess | null> = findGameProcess
): GameQuery {
  let client: AditorrecClient | null = null
  let failures = 0
  let generation = 0
  let exited = false
  let inflight: Promise<GameProcess | null> | null = null

  const connect = (): AditorrecClient => {
    if (client) return client
    const made = makeClient()
    // A recorder that exits between polls is replaced, so the relaunch starts with fresh client state.
    made.once('crash', () => {
      if (client !== made) return
      client = null
      exited = true
    })
    return (client = made)
  }

  const query = async (): Promise<GameProcess | null> => {
    // shortcut: stop querying the recorder after 3 consecutive failures until close(); upgrade if live recorder recovery is added
    if (failures >= RECORDER_QUERY_FAILURE_LIMIT) return fallback()
    const gen = generation
    if (exited) {
      exited = false
      await new Promise((resolve) => setTimeout(resolve, RECORDER_RELAUNCH_DELAY_MS))
      if (gen !== generation) return null
    }
    const active = connect()
    try {
      const list = await active.processes(GAME_IMAGE_PREFIXES)
      if (gen !== generation) return null
      failures = 0
      return pickGameProcess(list)
    } catch {
      if (client === active) client = null
      await active.close().catch(() => {})
      // close() during the query is a shutdown, not a failed query.
      if (gen !== generation) return null
      failures++
      return fallback()
    }
  }

  return {
    // Polls and manual starts share one query, so a failure counts once and tasklist never runs concurrently.
    find: () => inflight ?? (inflight = query().finally(() => { inflight = null })),
    async close(): Promise<void> {
      generation++
      failures = 0
      const active = client
      client = null
      await active?.close()
    }
  }
}

// Recheck image names every 10 polls (normally 30 seconds) to bound stale detection after PID reuse.
export const GAME_PROCESS_RECHECK_POLLS = 10

export function createGameProcessFinder(find = findGameProcess): () => Promise<GameProcess | null> {
  let known: GameProcess | null = null
  let polls = 0
  return async () => {
    if (known && ++polls < GAME_PROCESS_RECHECK_POLLS) {
      try {
        process.kill(known.pid, 0)
        return known
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EPERM') return known
        if (code !== 'ESRCH') throw error
      }
    }
    // Keep retrying enumeration after a failed recheck, even if the old PID is alive.
    polls = GAME_PROCESS_RECHECK_POLLS
    known = await find()
    polls = 0
    return known
  }
}

export function sameProcess(a: GameProcess | null, b: GameProcess | null): boolean {
  return a === b || (a !== null && b !== null && a.game === b.game && a.pid === b.pid)
}

/** Polls never overlap; a failed process query does not mean the game has closed. */
export class GameWatcher<T> {
  private timer: ReturnType<typeof setTimeout> | null = null
  private running = false
  private generation = 0
  private candidate: T | null = null
  private count = 0

  constructor(
    private find: () => Promise<T | null>,
    private interval: number,
    private changed: (value: T | null) => void,
    private failed: (error: unknown) => void,
    private same: (a: T | null, b: T | null) => boolean = (a, b) => a === b
  ) {}

  start(): void {
    if (this.running) return
    this.running = true
    this.candidate = null
    this.count = 0
    void this.poll(++this.generation)
  }

  stop(): void {
    this.running = false
    this.generation++
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private async poll(generation: number): Promise<void> {
    try {
      // The hold expires if the shutdown is cancelled; reporting no game here would finish a recording.
      if (isSessionEnding()) return
      const value = await this.find()
      if (!this.running || generation !== this.generation || isSessionEnding()) return
      const firstPoll = this.count === 0
      this.count = this.same(value, this.candidate) ? Math.min(this.count + 1, 2) : 1
      this.candidate = value
      // Report startup presence immediately; debounce later transitions while retaining stable poll notifications.
      if (firstPoll || this.count >= 2) this.changed(value)
    } catch (error) {
      if (this.running && generation === this.generation && !isSessionEnding()) this.failed(error)
    } finally {
      if (this.running && generation === this.generation) {
        this.timer = setTimeout(() => void this.poll(generation), this.interval)
        this.timer.unref()
      }
    }
  }
}
