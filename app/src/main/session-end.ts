/**
 * Windows shutdown and sign-out do not emit before-quit, so the quit guard never runs. Child processes started while the
 * session ends fail to load (0xC0000142) and show a system error dialog, so none may be started from the first message on.
 * The hold expires because a shutdown cancelled by another app sends no event.
 */
export const SESSION_END_HOLD_MS = 30_000
let deadline = 0

export function holdForSessionEnd(): void {
  deadline = Date.now() + SESSION_END_HOLD_MS
}

export function isSessionEnding(): boolean {
  return Date.now() < deadline
}

interface SessionWindow {
  on(event: 'query-session-end' | 'session-end', listener: () => void): unknown
}

export function watchSessionEnd(win: SessionWindow, { onQuery, onEnd }: {
  onQuery?: () => void
  onEnd: () => void
}): void {
  win.on('query-session-end', () => {
    holdForSessionEnd()
    onQuery?.()
  })
  win.on('session-end', () => {
    holdForSessionEnd()
    onEnd()
  })
}
