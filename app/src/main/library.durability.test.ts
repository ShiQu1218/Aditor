import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { Library } from './library'

let dir: string
let file: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aditor-lib-'))
  file = path.join(dir, 'library.json')
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  fs.rmSync(dir, { recursive: true, force: true })
})

/** Another process holds library.json until the returned mock is restored. */
function lockLibraryFile() {
  return vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
    throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
  })
}

describe('Library durability (I3)', () => {
  it('reports unchanged patches without saving, fsyncing, or scheduling progress writes', () => {
    vi.useFakeTimers()
    const lib = new Library(file)
    const video = 'D:/Videos/a.mp4'
    lib.add([video])
    lib.update(video, { counts: { knock: 2, assist: 1 }, hl: 3 })
    const save = vi.spyOn(lib, 'save')
    const sync = vi.spyOn(fs, 'fsyncSync')
    expect(lib.update(video, { counts: { assist: 1, knock: 2 }, hl: 3 })).toBe(false)
    expect(lib.update(video, { status: 'pending', progress: 0 })).toBe(false)
    expect(lib.update(video, { error: undefined })).toBe(false)
    expect(lib.update(video, {})).toBe(false)
    expect(lib.update('D:/Videos/missing.mp4', { hl: 3 })).toBe(false)
    vi.advanceTimersByTime(2100)
    expect(lib.flush()).toBe(true)
    expect(save).not.toHaveBeenCalled()
    expect(sync).not.toHaveBeenCalled()
  })

  it('saves and fsyncs changed nested values and clears optional values immediately', () => {
    const lib = new Library(file)
    const video = 'D:/Videos/a.mp4'
    lib.add([video])
    lib.update(video, { counts: { knock: 2, assist: 1 }, hl: 3 })
    const sync = vi.spyOn(fs, 'fsyncSync')
    expect(lib.update(video, { counts: { knock: 2, assist: 0 }, hl: undefined })).toBe(true)
    expect(sync).toHaveBeenCalledTimes(1)
    expect(new Library(file).get(video)).toMatchObject({ counts: { knock: 2, assist: 0 } })
    expect(new Library(file).get(video)?.hl).toBeUndefined()
  })

  it('leaves pending progress scheduled when an unchanged patch is skipped', () => {
    vi.useFakeTimers()
    const lib = new Library(file)
    const video = 'D:/Videos/a.mp4'
    lib.add([video])
    const sync = vi.spyOn(fs, 'fsyncSync')
    expect(lib.update(video, { progress: 0.5 })).toBe(true)
    vi.advanceTimersByTime(1000)
    expect(lib.update(video, { progress: 0.5 })).toBe(false)
    vi.advanceTimersByTime(1000)
    expect(sync).toHaveBeenCalledTimes(1)
    expect(new Library(file).get(video)?.progress).toBe(0.5)
  })

  it('keeps failed changed updates dirty when an unchanged retry is skipped', () => {
    const lib = new Library(file)
    const video = 'D:/Videos/a.mp4'
    lib.add([video])
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('disk full') })
    expect(lib.update(video, { hl: 3 })).toBe(true)
    expect(lib.update(video, { hl: 3 })).toBe(false)
    expect(new Library(file).get(video)?.hl).toBeUndefined()
    expect(lib.flush()).toBe(true)
    expect(new Library(file).get(video)?.hl).toBe(3)
  })

  it('keeps sources when persisting removal intent fails, including ENOENT and bulk removal', () => {
    const video = path.join(dir, 'recorded.mp4')
    fs.writeFileSync(video, 'keep')
    const lib = new Library(file, () => { throw Object.assign(new Error('cannot persist intent'), { code: 'ENOENT' }) })
    lib.add([video], 'recording')
    expect(() => lib.remove(video)).toThrow('cannot persist intent')
    expect(lib.removeMany([video])).toEqual({ removed: [], failed: [video] })
    expect(fs.existsSync(video)).toBe(true)
    expect(lib.get(video)).toBeDefined()
  })
  it('deletes recorded sources after reloading and persists removal', () => {
    const video = path.join(dir, 'recorded.mp4')
    fs.writeFileSync(video, 'recording')
    const lib = new Library(file)
    lib.add([video], 'recording')
    expect(new Library(file).get(video)?.source).toBe('recording')
    expect(new Library(file).remove(video.toUpperCase())).toBe(true)
    expect(fs.existsSync(video)).toBe(false)
    expect(new Library(file).getEntries()).toEqual([])
  })

  it('preserves external sources and legacy sources with unknown provenance', () => {
    const external = path.join(dir, 'external.mp4')
    const legacy = path.join(dir, 'legacy.mp4')
    fs.writeFileSync(external, 'external')
    fs.writeFileSync(legacy, 'legacy')
    const lib = new Library(file)
    lib.add([external, legacy])
    lib.update(legacy, { source: undefined })
    const reloaded = new Library(file)
    expect(reloaded.remove(external)).toBe(true)
    expect(reloaded.remove(legacy)).toBe(true)
    expect(fs.readFileSync(external, 'utf8')).toBe('external')
    expect(fs.readFileSync(legacy, 'utf8')).toBe('legacy')
  })

  it('marks recordings already imported by a watcher without duplicating them or losing ownership on reimport', () => {
    const lib = new Library(file)
    const video = path.join(dir, 'watched.mp4')
    lib.add([video])
    expect(lib.add([video], 'recording')).toEqual([])
    lib.add([video])
    const entries = new Library(file).getEntries()
    expect(entries).toHaveLength(1)
    expect(entries[0].source).toBe('recording')
  })

  it('retains the entry and source when deletion fails', () => {
    const video = path.join(dir, 'locked.mp4')
    fs.writeFileSync(video, 'recording')
    const lib = new Library(file)
    lib.add([video], 'recording')
    vi.spyOn(fs, 'unlinkSync').mockImplementation(() => {
      throw Object.assign(new Error('file is busy'), { code: 'EBUSY' })
    })
    expect(() => lib.remove(video)).toThrow('file is busy')
    expect(new Library(file).get(video)).toBeDefined()
    expect(lib.get(video)).toBeDefined()
    expect(fs.existsSync(video)).toBe(true)
  })

  it('removes missing recorded files and ignores paths outside the library', () => {
    const lib = new Library(file)
    lib.add([path.join(dir, 'missing.mp4')], 'recording')
    expect(lib.remove(path.join(dir, 'missing.mp4'))).toBe(true)
    const outside = path.join(dir, 'outside.mp4')
    fs.writeFileSync(outside, 'keep')
    expect(lib.remove(outside)).toBe(false)
    expect(fs.existsSync(outside)).toBe(true)
  })

  it('a corrupt library.json is moved to library.bak.<ts>.json (not overwritten) and reported', () => {
    fs.writeFileSync(file, '[{"path":"D:/a.mp4",')
    const lib = new Library(file)
    expect(lib.getEntries()).toEqual([])
    expect(lib.corruptBackup).toMatch(/library\.bak\.\d+\.json$/)
    expect(fs.readFileSync(lib.corruptBackup!, 'utf-8')).toBe('[{"path":"D:/a.mp4",')
    lib.add(['D:/Videos/new.mp4'])
    expect(fs.readFileSync(lib.corruptBackup!, 'utf-8')).toBe('[{"path":"D:/a.mp4",')
  })

  it('an unreadable library.json (locked) is never overwritten, even when the backup rename also fails', () => {
    const original = JSON.stringify([{ path: 'D:/a.mp4', status: 'done', favorite: true }])
    fs.writeFileSync(file, original)
    const read = lockLibraryFile()
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('EBUSY')
    })
    const lib = new Library(file)
    lib.add(['D:/Videos/new.mp4'])
    expect(lib.flush()).toBe(false)
    read.mockRestore()
    rename.mockRestore()
    expect(fs.readFileSync(file, 'utf-8')).toBe(original)
  })

  it('a lock that clears within a moment does not affect loading', () => {
    fs.writeFileSync(file, JSON.stringify([{ path: 'D:/a.mp4', status: 'done' }]))
    vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
    })
    expect(new Library(file).get('D:/a.mp4')?.status).toBe('done')
  })

  it('loads an unavailable library on its own once it is readable and keeps what was added meanwhile', () => {
    vi.useFakeTimers()
    fs.writeFileSync(file, JSON.stringify([
      { path: 'D:/a.mp4', source: 'recording', addedAt: 1, status: 'done', favorite: true, progress: 1, hl: 3 },
      { path: 'D:/b.mp4', addedAt: 2, status: 'analyzing', favorite: false, progress: 0.5, analyzingSince: 5 }
    ]))
    const read = lockLibraryFile()
    const lib = new Library(file)
    const recovered = vi.fn()
    lib.onRecovered = recovered
    lib.add(['D:/A.mp4', 'D:/new.mp4'])
    vi.advanceTimersByTime(4000)
    expect(recovered).not.toHaveBeenCalled()

    read.mockRestore()
    vi.advanceTimersByTime(2000)
    expect(recovered).toHaveBeenCalledTimes(1)
    for (const loaded of [lib, new Library(file)]) {
      expect(loaded.getEntries().map((e) => [e.path, e.status])).toEqual([['D:/a.mp4', 'done'], ['D:/b.mp4', 'pending'], ['D:/new.mp4', 'pending']])
      expect(loaded.get('D:/a.mp4')).toMatchObject({ source: 'recording', addedAt: 1, favorite: true, hl: 3 })
    }
    expect(lib.flush()).toBe(true)
    vi.advanceTimersByTime(10_000)
    expect(recovered).toHaveBeenCalledTimes(1)
  })

  it('a save recovers the library immediately instead of waiting for the next retry', () => {
    fs.writeFileSync(file, JSON.stringify([{ path: 'D:/a.mp4', status: 'done' }]))
    const read = lockLibraryFile()
    const lib = new Library(file)
    read.mockRestore()
    lib.add(['D:/new.mp4'])
    expect(lib.flush()).toBe(true)
    expect(new Library(file).getEntries()).toHaveLength(2)
  })

  it('saveFailure() codes a blocked save so finalization telemetry can tell it apart', () => {
    fs.writeFileSync(file, '[]')
    lockLibraryFile()
    const lib = new Library(file)
    lib.add(['D:/Videos/new.mp4'])
    expect(lib.flush()).toBe(false)
    expect(lib.saveFailure()).toMatchObject({ code: 'LIBRARY_SAVE_BLOCKED' })
  })

  it('saveFailure() keeps the syscall and cause of a failed write', () => {
    const lib = new Library(file)
    const cause = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC', syscall: 'write' })
    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw cause })
    lib.add(['D:/Videos/new.mp4'])
    expect(lib.flush()).toBe(false)
    const failure = lib.saveFailure()
    expect(failure).toMatchObject({ code: 'LIBRARY_SAVE_FAILED', syscall: 'write', cause })
    expect(failure.message).toContain('ENOSPC')
  })

  it('a corrupt library.json whose backup fails is never overwritten', () => {
    fs.writeFileSync(file, '[{"path":')
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('EBUSY')
    })
    const lib = new Library(file)
    expect(lib.corruptBackup).toBeNull()
    lib.add(['D:/Videos/new.mp4'])
    rename.mockRestore()
    expect(fs.readFileSync(file, 'utf-8')).toBe('[{"path":')
  })

  it('a JSON value that is not an array is treated as corrupt too', () => {
    fs.writeFileSync(file, '{"entries":[]}')
    const lib = new Library(file)
    expect(lib.corruptBackup).not.toBeNull()
  })

  it('a healthy file has no corruptBackup', () => {
    fs.writeFileSync(file, '[]')
    expect(new Library(file).corruptBackup).toBeNull()
  })

  it('save is atomic: writes a tmp file then renames (no leftover tmp, original intact when rename fails)', () => {
    const lib = new Library(file)
    lib.add(['D:/Videos/a.mp4'])
    expect(fs.readdirSync(dir)).toEqual(['library.json'])
    const before = fs.readFileSync(file, 'utf-8')
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('EPERM')
    })
    expect(() => lib.add(['D:/Videos/b.mp4'])).not.toThrow()
    spy.mockRestore()
    expect(fs.readFileSync(file, 'utf-8')).toBe(before)
    expect(lib.flush()).toBe(true)
    expect(new Library(file).get('D:/Videos/b.mp4')).toBeDefined()
  })

  it('keeps a failed recording add dirty so duplicate import retries persistence', () => {
    const video = 'D:/Videos/retry.mp4'
    const lib = new Library(file)
    const spy = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('EPERM')
    })
    expect(() => lib.add([video], 'recording')).not.toThrow()
    spy.mockRestore()
    expect(lib.add([video], 'recording')).toEqual([])
    expect(new Library(file).get(video)?.source).toBe('recording')
  })

  it('progress-only updates are kept in memory and written at most once per 2 s; flush() writes immediately', () => {
    vi.useFakeTimers()
    const lib = new Library(file)
    lib.add(['D:/Videos/a.mp4'])
    const writes = vi.spyOn(fs, 'renameSync')
    for (let i = 1; i <= 20; i++) lib.update('D:/Videos/a.mp4', { progress: i / 20 })
    expect(writes).toHaveBeenCalledTimes(0)
    vi.advanceTimersByTime(2100)
    expect(writes).toHaveBeenCalledTimes(1)
    expect(JSON.parse(fs.readFileSync(file, 'utf-8'))[0].progress).toBe(1)
    lib.update('D:/Videos/a.mp4', { progress: 0.5 })
    lib.flush()
    expect(writes).toHaveBeenCalledTimes(2)
    writes.mockRestore()
  })

  it('a status change is written immediately (and supersedes pending progress)', () => {
    vi.useFakeTimers()
    const lib = new Library(file)
    lib.add(['D:/Videos/a.mp4'])
    lib.update('D:/Videos/a.mp4', { progress: 0.4 })
    lib.update('D:/Videos/a.mp4', { status: 'done', progress: 1 })
    const saved = JSON.parse(fs.readFileSync(file, 'utf-8'))[0]
    expect(saved.status).toBe('done')
    expect(saved.progress).toBe(1)
  })

  it('keeps a failed progress write pending for an explicit flush without timer exceptions', () => {
    vi.useFakeTimers()
    const lib = new Library(file)
    lib.add(['D:/Videos/a.mp4'])
    const spy = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('EPERM')
    })
    lib.update('D:/Videos/a.mp4', { progress: 0.5 })
    expect(() => vi.advanceTimersByTime(2100)).not.toThrow()
    spy.mockRestore()
    expect(lib.flush()).toBe(true)
    expect(new Library(file).get('D:/Videos/a.mp4')?.progress).toBe(0.5)
  })
})
