import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppQuitGuard, createQuitGuard } from './quit-guard'

const ev = () => {
  let prevented = false
  return {
    get prevented() {
      return prevented
    },
    preventDefault: () => {
      prevented = true
    }
  }
}

const deferred = () => {
  let resolve!: (value: void | PromiseLike<void>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('quit guard (I7)', () => {
  it('holds the quit until every task (export cancel, proxy cancel, engine stop) has finished', async () => {
    let finishExport!: () => void
    const tasks = [
      () => new Promise<void>((r) => (finishExport = r)),
      vi.fn(async () => undefined)
    ]
    const quit = vi.fn()
    const g = createQuitGuard({ tasks, quit, timeoutMs: 5000 })
    const x = ev()
    g.onBeforeQuit(x)
    expect(x.prevented).toBe(true)
    await new Promise((r) => setTimeout(r, 20))
    expect(quit).not.toHaveBeenCalled()
    finishExport()
    await new Promise((r) => setTimeout(r, 20))
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('quits anyway after the timeout when a task hangs', async () => {
    const quit = vi.fn()
    const g = createQuitGuard({ tasks: [() => new Promise(() => undefined)], quit, timeoutMs: 50 })
    g.onBeforeQuit(ev())
    await new Promise((r) => setTimeout(r, 150))
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('a failing task does not block the quit; the second before-quit (from quit()) passes through', async () => {
    const quit = vi.fn()
    const g = createQuitGuard({ tasks: [async () => { throw new Error('x') }], quit, timeoutMs: 1000 })
    g.onBeforeQuit(ev())
    await new Promise((r) => setTimeout(r, 20))
    expect(quit).toHaveBeenCalledTimes(1)
    const again = ev()
    g.onBeforeQuit(again)
    expect(again.prevented).toBe(false)
  })

  it('repeated before-quit while running does not start the tasks twice', async () => {
    const task = vi.fn(() => new Promise<void>((r) => setTimeout(r, 30)))
    const g = createQuitGuard({ tasks: [task], quit: () => undefined, timeoutMs: 1000 })
    g.onBeforeQuit(ev())
    g.onBeforeQuit(ev())
    expect(task).toHaveBeenCalledTimes(1)
  })
})

describe('quit guard critical finalization (D5)', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('never cuts off a critical task at the general timeout', async () => {
    vi.useFakeTimers()
    const finalize = deferred()
    const cleanup = vi.fn(async () => undefined)
    const quit = vi.fn()
    const g = createQuitGuard({
      criticalTasks: [() => finalize.promise],
      tasks: [cleanup],
      quit,
      timeoutMs: 5000
    })
    const x = ev()
    g.onBeforeQuit(x)
    expect(x.prevented).toBe(true)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(quit).not.toHaveBeenCalled()
    // Ordinary cleanup only starts after critical work has settled.
    expect(cleanup).not.toHaveBeenCalled()

    finalize.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('lets the quit continue when a critical task rejects', async () => {
    vi.useFakeTimers()
    const finalize = deferred()
    const quit = vi.fn()
    // `tasks` is required; pass an empty list when only critical work is under test.
    const g = createQuitGuard({ criticalTasks: [() => finalize.promise], tasks: [], quit, timeoutMs: 5000 })
    g.onBeforeQuit(ev())
    finalize.reject(new Error('remux failed'))
    await vi.advanceTimersByTimeAsync(0)
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('lets the quit continue when a critical task throws synchronously', async () => {
    vi.useFakeTimers()
    const quit = vi.fn()
    const g = createQuitGuard({
      criticalTasks: [() => { throw new Error('stop failed') }],
      tasks: [],
      quit,
      timeoutMs: 5000
    })
    g.onBeforeQuit(ev())
    await vi.advanceTimersByTimeAsync(0)
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('still times out ordinary cleanup after critical work completes', async () => {
    vi.useFakeTimers()
    const finalize = deferred()
    const cleanup = vi.fn(() => new Promise<void>(() => undefined))
    const quit = vi.fn()
    const g = createQuitGuard({ criticalTasks: [() => finalize.promise], tasks: [cleanup], quit, timeoutMs: 5000 })
    g.onBeforeQuit(ev())
    // The cleanup timeout has not started yet, so a long remux does not consume the bound.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(quit).not.toHaveBeenCalled()
    finalize.resolve()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(4999)
    expect(quit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('starts early cleanup while critical finalization is still in progress', async () => {
    vi.useFakeTimers()
    const finalize = deferred()
    const early = vi.fn(async () => undefined)
    const quit = vi.fn()
    const g = createQuitGuard({
      earlyTasks: [early],
      criticalTasks: [() => finalize.promise],
      tasks: [],
      quit,
      timeoutMs: 5000
    })
    g.onBeforeQuit(ev())
    expect(early).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(quit).not.toHaveBeenCalled()

    finalize.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('runs once while quitting is in progress and lets the quit triggered by quit() through', async () => {
    vi.useFakeTimers()
    const finalize = deferred()
    const critical = vi.fn(() => finalize.promise)
    const cleanup = vi.fn(async () => undefined)
    const quit = vi.fn()
    const g = createQuitGuard({ criticalTasks: [critical], tasks: [cleanup], quit, timeoutMs: 5000 })
    const first = ev()
    const second = ev()
    g.onBeforeQuit(first)
    g.onBeforeQuit(second)
    expect(first.prevented).toBe(true)
    expect(second.prevented).toBe(true)
    expect(critical).toHaveBeenCalledTimes(1)

    finalize.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(quit).toHaveBeenCalledTimes(1)

    const after = ev()
    g.onBeforeQuit(after)
    expect(after.prevented).toBe(false)
  })
})

describe('main quit wiring (D5)', () => {
  it('waits until recording finalization before cancelling thumbnails and waits for their cleanup before quitting', async () => {
    vi.useFakeTimers()
    const finalized = deferred()
    const thumbnails = deferred()
    const cancelThumbnails = vi.fn(() => thumbnails.promise)
    const quit = vi.fn()
    const deps = {
      stopRecording: () => finalized.promise,
      flushLibrary: () => true,
      stopEngine: () => undefined,
      cancelExport: () => undefined,
      cancelProxies: () => undefined,
      cancelThumbnails,
      stopWatcher: () => undefined,
      quit,
      timeoutMs: 5000
    }
    const guard = createAppQuitGuard(deps)
    guard.onBeforeQuit(ev())
    await vi.advanceTimersByTimeAsync(60_000)
    expect(cancelThumbnails).not.toHaveBeenCalled()
    finalized.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(cancelThumbnails).toHaveBeenCalledTimes(1)
    expect(quit).not.toHaveBeenCalled()
    thumbnails.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('blocks quitting and installing when the final library flush fails, then allows retry', async () => {
    vi.useFakeTimers()
    const flushLibrary = vi.fn(() => false).mockReturnValueOnce(true)
    const stopEngine = vi.fn()
    const cancelThumbnails = vi.fn()
    const quit = vi.fn()
    const installUpdate = vi.fn(() => false)
    const onQuitBlocked = vi.fn()
    const cancelled = deferred()
    const guard = createAppQuitGuard({
      stopRecording: () => undefined,
      flushLibrary,
      stopEngine,
      cancelThumbnails,
      cancelExport: () => cancelled.promise,
      cancelProxies: () => undefined,
      stopWatcher: () => undefined,
      onQuitBlocked,
      installUpdate,
      quit,
      timeoutMs: 5000
    })
    guard.onBeforeQuit(ev())
    await vi.advanceTimersByTimeAsync(6000)
    expect(onQuitBlocked).not.toHaveBeenCalled()
    cancelled.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(onQuitBlocked).toHaveBeenCalledTimes(1)
    expect(stopEngine).not.toHaveBeenCalled()
    expect(cancelThumbnails).not.toHaveBeenCalled()
    expect(installUpdate).not.toHaveBeenCalled()
    expect(quit).not.toHaveBeenCalled()
    flushLibrary.mockReturnValue(true)
    guard.onBeforeQuit(ev())
    await vi.advanceTimersByTimeAsync(0)
    expect(quit).toHaveBeenCalledTimes(1)
    expect(cancelThumbnails).toHaveBeenCalledTimes(1)
    const finalEvent = ev()
    guard.onBeforeQuit(finalEvent)
    expect(finalEvent.prevented).toBe(false)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('finalizes the recording before flushing the library and running bounded cleanup', async () => {
    vi.useFakeTimers()
    const order: string[] = []
    const finalized = deferred()
    const quit = vi.fn(() => order.push('quit'))
    const guard = createAppQuitGuard({
      stopRecording: async () => {
        order.push('recording:start')
        await finalized.promise
        order.push('recording:done')
      },
      flushWindow: async () => { order.push('window:flush'); return true },
      flushLibrary: () => order.push('library:flush'),
      hideWindow: () => order.push('window:hide'),
      destroyWindow: () => order.push('window:destroy'),
      installUpdate: () => { order.push('installer'); return false },
      stopEngine: async () => { order.push('engine:stop') },
      cancelExport: async () => { order.push('export:cancel') },
      cancelProxies: async () => { order.push('proxy:cancel') },
      stopWatcher: () => order.push('watch:stop'),
      quit,
      timeoutMs: 5000
    })

    guard.onBeforeQuit(ev())
    await vi.advanceTimersByTimeAsync(0)
    // Edits are saved before anything stops; the save repeats after the long recording finalization.
    expect(order).toEqual(['window:flush', 'library:flush', 'export:cancel', 'proxy:cancel', 'watch:stop', 'recording:start'])

    finalized.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(order.slice(5)).toEqual([
      'recording:start',
      'recording:done',
      'window:flush',
      'library:flush',
      'window:hide',
      'engine:stop',
      'installer',
      'window:destroy',
      'quit'
    ])
  })

  it.each(['window', 'library'])('refuses the quit before stopping anything when the %s cannot be saved', async (failing) => {
    vi.useFakeTimers()
    let saved = false
    const stopped = vi.fn()
    const quit = vi.fn()
    const onQuitBlocked = vi.fn()
    const guard = createAppQuitGuard({
      stopRecording: stopped,
      flushWindow: async () => failing !== 'window' || saved,
      flushLibrary: () => failing !== 'library' || saved,
      hideWindow: stopped,
      destroyWindow: stopped,
      stopEngine: stopped,
      cancelExport: stopped,
      cancelProxies: stopped,
      stopWatcher: stopped,
      onQuitBlocked,
      quit,
      timeoutMs: 5000
    })
    guard.onBeforeQuit(ev())
    await vi.advanceTimersByTimeAsync(6000)
    expect(onQuitBlocked).toHaveBeenCalledTimes(1)
    expect(stopped).not.toHaveBeenCalled()
    expect(quit).not.toHaveBeenCalled()

    saved = true
    guard.onBeforeQuit(ev())
    await vi.advanceTimersByTimeAsync(0)
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('flushes the library after a failed recording stop and still bounds the engine stop', async () => {
    vi.useFakeTimers()
    const order: string[] = []
    const quit = vi.fn()
    const guard = createAppQuitGuard({
      stopRecording: () => { throw new Error('recorder failed') },
      flushLibrary: () => order.push('library:flush'),
      stopEngine: () => new Promise<void>(() => undefined),
      cancelExport: async () => undefined,
      cancelProxies: async () => undefined,
      stopWatcher: () => undefined,
      quit,
      timeoutMs: 5000
    })

    guard.onBeforeQuit(ev())
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(4999)
    // Once before anything stops, once after the failed recording stop.
    expect(order).toEqual(['library:flush', 'library:flush'])
    expect(quit).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(quit).toHaveBeenCalledTimes(1)
  })
})
