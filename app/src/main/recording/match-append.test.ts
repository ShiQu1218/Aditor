import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import { spawnSync } from 'child_process'
import { cutMatches, finalizeSession } from './finalize'
import { MatchAppender } from './match-append'
import { copySegments, createSegments, ffmpeg, makeDeps, sessionDir, tempRoot } from './test-support'

describe.skipIf(!ffmpeg)('match copy written while recording', () => {
  let source = ''
  let segments = ''
  const roots: string[] = []
  beforeAll(() => { source = tempRoot(); segments = createSegments(source, 80) })
  afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })
  afterAll(() => fs.rmSync(source, { recursive: true, force: true }))

  function rig() {
    const base = tempRoot()
    roots.push(base)
    const deps = makeDeps(base)
    deps.ffmpegPath = ffmpeg!
    deps.notify = vi.fn()
    const dir = sessionDir(base)
    copySegments(segments, dir)
    fs.writeFileSync(path.join(dir, 'recording.json'),
      JSON.stringify({ startedAt: new Date(2026, 9, 18, 12, 34).getTime(), postAnalysis: 'none', mode: 'match', game: 'apex', gameAspect: '1920x1440' }))
    const index = fs.readFileSync(path.join(dir, 'index.jsonl'), 'utf8').trim().split('\n')
    const log = vi.fn()
    const append = new MatchAppender(dir, ffmpeg!, log)
    /** Recorder and live engine state once `seconds` have been recorded. */
    const recorded = (seconds: number, matches: { start: number; end: number | null }[]): Promise<string[]> => {
      fs.writeFileSync(path.join(dir, 'index.jsonl'), index.slice(0, seconds / 2).join('\n') + '\n')
      fs.writeFileSync(path.join(dir, 'live.json'), JSON.stringify({ matches }))
      return cutMatches(dir, deps, { append })
    }
    const copied = (): number[] => (append as unknown as { copy: { sequences: number[] } | null }).copy?.sequences ?? []
    return { dir, deps, log, append, recorded, copied, copyFile: path.join(dir, 'append.mp4') }
  }

  /** Every packet's timing and content, plus the tags, as a player or the engine sees them. */
  function media(file: string): { packets: string[]; tags: Record<string, string>; starts: number[] } {
    const ffprobe = path.join(path.dirname(ffmpeg!), 'ffprobe' + path.extname(ffmpeg!))
    const result = spawnSync(ffprobe, ['-v', 'error', '-show_data_hash', 'crc32', '-of', 'json', '-show_entries',
      'packet=stream_index,pts,dts,duration,flags,data_hash:stream=start_pts:format_tags', file],
      { windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    expect(result.status, result.stderr).toBe(0)
    const doc = JSON.parse(result.stdout)
    return { packets: doc.packets.map((p: object) => JSON.stringify(p)).sort(), tags: doc.format.tags, starts: doc.streams.map((s: any) => s.start_pts) }
  }

  /** The same match joined from its segments, without a running copy. */
  async function joined(match: { start: number; end: number }) {
    const r = rig()
    fs.writeFileSync(path.join(r.dir, 'live.json'), JSON.stringify({ matches: [match] }))
    return media((await cutMatches(r.dir, r.deps, { finishing: true }))[0])
  }

  it('publishes a video identical to joining the segments, including the audio offset and tags', async () => {
    const r = rig()
    expect(await r.recorded(30, [{ start: 11, end: null }])).toEqual([])
    expect(r.copied()).toEqual([])
    await r.recorded(50, [{ start: 11, end: null }])
    // 48 s is the newest segment start: an end up to 30 s earlier must still fit, plus the 5 s after it.
    expect(r.copied()).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12])
    const { proc } = (r.append as unknown as { copy: { proc: { stdin: NodeJS.WritableStream } } }).copy
    const listeners = proc.stdin.listenerCount('error')
    await r.recorded(62, [{ start: 11, end: 57 }])
    expect(proc.stdin.listenerCount('error')).toBe(listeners)
    expect(r.copied().at(-1)).toBe(31)
    const [output] = await r.recorded(66, [{ start: 11, end: 57 }])
    expect(r.log).toHaveBeenCalledWith('match 1 published from its running copy')
    const actual = media(output)
    expect(actual).toEqual(await joined({ start: 11, end: 57 }))
    expect(actual.starts[1]).toBeGreaterThan(0)
    expect(actual.tags.aditor_game).toBe('apex')
    expect(fs.existsSync(r.copyFile)).toBe(false)
  })

  it('joins the segments when the match end is dated back before footage already copied', async () => {
    const r = rig()
    await r.recorded(80, [{ start: 11, end: null }])
    expect(r.copied().at(-1)).toBe(27)
    const [output] = await r.recorded(80, [{ start: 11, end: 31 }])
    expect(r.log).toHaveBeenCalledWith(expect.stringContaining('does not fit'))
    expect(media(output)).toEqual(await joined({ start: 11, end: 31 }))
    expect(fs.existsSync(r.copyFile)).toBe(false)
  })

  it('joins the segments when ffmpeg dies during the match, and does not start another copy', async () => {
    const r = rig()
    await r.recorded(60, [{ start: 11, end: null }])
    const { copy } = r.append as unknown as { copy: { proc: { kill(): void }; exited: Promise<boolean> } }
    copy.proc.kill()
    await copy.exited
    await r.recorded(70, [{ start: 11, end: null }])
    const [output] = await r.recorded(80, [{ start: 11, end: 57 }])
    expect(media(output)).toEqual(await joined({ start: 11, end: 57 }))
    expect(r.log).toHaveBeenCalledTimes(1)
    expect(r.deps.notify).not.toHaveBeenCalled()
  })

  it('gives up on an ffmpeg that stops reading', async () => {
    const r = rig()
    await r.recorded(50, [{ start: 11, end: null }])
    const { copy } = r.append as unknown as { copy: { proc: { stdin: { write: unknown } }; exited: Promise<boolean> } }
    // Like a full pipe nobody reads: the write settles only once ffmpeg is gone.
    copy.proc.stdin.write = (_chunk: Buffer, done: (error: Error) => void) => { void copy.exited.then(() => done(new Error('EPIPE'))) }
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void) => setImmediate(run)) as never)
    await r.recorded(60, [{ start: 11, end: null }]).finally(() => timer.mockRestore())
    expect(r.log).toHaveBeenCalledWith(expect.stringContaining('copy failed'))
    const [output] = await r.recorded(80, [{ start: 11, end: 57 }])
    expect(media(output)).toEqual(await joined({ start: 11, end: 57 }))
  })

  it('keeps recording when ffmpeg cannot be started', async () => {
    const r = rig()
    const append = new MatchAppender(r.dir, path.join(r.dir, 'missing.exe'), r.log)
    await append.advance(0, [{ seq: 1, pts: 0, dur: 2 }], { startedAt: 0, postAnalysis: 'none', mode: 'match' })
    expect(r.log).toHaveBeenCalledWith(expect.stringContaining('copy failed'))
    expect(await append.finish(0, [{ seq: 1, pts: 0, dur: 2 }], path.join(r.dir, 'part.mp4'))).toBe(false)
  })

  it('copies back-to-back matches one after the other', async () => {
    const r = rig()
    const first = { start: 3, end: 33 }
    await r.recorded(36, [first, { start: 33, end: null }])
    expect(r.copied()[0]).toBe(1)
    const [one] = await r.recorded(80, [first, { start: 33, end: null }])
    expect(r.copied()[0]).toBe(15)
    const [two] = await finalizeSession(r.dir, r.deps, r.append)
    expect(r.log.mock.calls).toEqual([['match 1 published from its running copy'], ['match 2 published from its running copy']])
    expect(media(one)).toEqual(await joined(first))
    // Finalization closes the open match at the last recorded segment.
    expect(media(two)).toEqual(await joined({ start: 33, end: 80 }))
    expect(fs.existsSync(r.dir)).toBe(false)
  })

  it('drops an unused copy so finalization can keep the whole recording and remove the work directory', async () => {
    const r = rig()
    await r.recorded(80, [{ start: 11, end: null }])
    fs.writeFileSync(path.join(r.dir, 'live.json.tmp'), '{')
    expect(await finalizeSession(r.dir, r.deps, r.append)).toHaveLength(1)
    expect(fs.existsSync(r.dir)).toBe(false)
  })
})
