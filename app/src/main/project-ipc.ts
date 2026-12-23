import { ProjectStore, StoredProject, isValidId } from './projects'
import type { SettingsStore } from './settings'

/** Minimal ipcMain subset (for dependency injection in tests). */
export interface IpcLike {
  handle(channel: string, fn: (event: any, ...args: any[]) => unknown): void
  on(channel: string, fn: (event: any, ...args: any[]) => void): void
}

/**
 * Project IPC: `projects:save` (async) and `projects:flushSync` (called by the renderer with sendSync when closing a window,
 * and writes to disk before returning). Both update `lastProjectId` in settings in the same call,
 * so the most recent save before closing can be restored at the next startup.
 */
export function registerProjectHandlers(
  ipc: IpcLike,
  store: ProjectStore,
  settings?: SettingsStore,
  onFlushDone?: (ok: boolean) => void
): void {
  const remember = (id: string): void => {
    try {
      if (settings && settings.get().lastProjectId !== id) settings.set({ lastProjectId: id })
    } catch (err) {
      console.error('[Projects] failed to record lastProjectId:', err)
    }
  }

  ipc.handle('projects:save', async (_e, p: StoredProject) => {
    await store.save(p)
    remember(p.id)
    return true
  })

  ipc.on('projects:flushSync', (event, p: StoredProject) => {
    try {
      store.saveSync(p)
      remember(p.id)
      event.returnValue = true
    } catch (err) {
      console.error('[Projects] flushSync failed:', err)
      event.returnValue = false
    }
  })

  ipc.on('projects:flushDone', (_event, ok?: boolean) => onFlushDone?.(ok !== false))

  ipc.handle('projects:load', async (_e, id: string) => store.load(id))
  // Sent by the renderer only after it actually switched to the project, so a failed switch cannot change what startup restores.
  ipc.handle('projects:markOpened', async (_e, id: string) => {
    if (!isValidId(id)) return false
    remember(id)
    return true
  })
  // Used by the renderer to show a notice when startup restore finds a corrupt or newer-version project (I12).
  ipc.handle('projects:lastError', async () =>
    store.lastErrorKind && store.lastError ? { kind: store.lastErrorKind, message: store.lastError } : null
  )
  ipc.handle('projects:list', async () => store.list())
  ipc.handle('projects:rename', async (_e, id: string, name: string) => store.rename(id, name))
  ipc.handle('projects:remove', async (_e, id: string) => {
    await store.remove(id)
    return true
  })
}

export interface CloseGateOptions {
  /** Ask the renderer to flush immediately (send `projects:flushRequest`). */
  request: () => void
  /** Actually close the window. */
  close: () => void
  /** Maximum wait (ms) when the renderer does not respond. */
  timeoutMs: number
  /** Allow the close immediately if the renderer is destroyed/crashed. */
  rendererAlive?: () => boolean
}

/**
 * Handshake that saves the renderer's edits. For the window `close` event: prevent the first close and ask the renderer to flush;
 * close after receiving an ack (`projects:flushDone`) or timing out; allow the second close triggered by the actual close.
 * `flush` does the same handshake without closing. Requests made while one is pending share its result.
 */
export function createCloseGate(opts: CloseGateOptions): {
  onClose: (e: { preventDefault(): void }) => void
  ack: (ok?: boolean) => void
  /** Resolves to false when the renderer reports that saving failed. */
  flush: () => Promise<boolean>
} {
  let closing = false
  let closeAllowed = false
  let waiting: Array<(saved: boolean) => void> = []
  let timer: ReturnType<typeof setTimeout> | undefined
  const alive = (): boolean => !opts.rendererAlive || opts.rendererAlive()

  const settle = (saved: boolean): void => {
    clearTimeout(timer)
    const callbacks = waiting
    waiting = []
    for (const callback of callbacks) callback(saved)
  }
  const requestFlush = (callback: (saved: boolean) => void): void => {
    waiting.push(callback)
    if (waiting.length > 1) return
    timer = setTimeout(() => settle(true), opts.timeoutMs)
    opts.request()
  }

  return {
    onClose(e) {
      if (closeAllowed || !alive()) return
      e.preventDefault()
      if (closing) return
      closing = true
      requestFlush((saved) => {
        closing = false
        if (!saved) return
        closeAllowed = true
        opts.close()
      })
    },
    ack: (ok = true) => settle(ok),
    flush: () => alive() ? new Promise((resolve) => requestFlush(resolve)) : Promise.resolve(true)
  }
}
