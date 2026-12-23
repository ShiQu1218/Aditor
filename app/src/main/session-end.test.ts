import { EventEmitter } from 'events'
import { afterEach, expect, it, vi } from 'vitest'
import { holdForSessionEnd, isSessionEnding, SESSION_END_HOLD_MS, watchSessionEnd } from './session-end'

afterEach(() => {
  vi.advanceTimersByTime(SESSION_END_HOLD_MS)
  vi.useRealTimers()
})

it('holds before callbacks, renews on session end, and expires after cancellation', () => {
  vi.useFakeTimers({ now: Date.now() - 120_000 })
  const win = new EventEmitter()
  const onQuery = vi.fn(() => expect(isSessionEnding()).toBe(true))
  const onEnd = vi.fn(() => expect(isSessionEnding()).toBe(true))
  watchSessionEnd(win, { onQuery, onEnd })
  expect(isSessionEnding()).toBe(false)
  win.emit('query-session-end')
  expect(onQuery).toHaveBeenCalledOnce()
  vi.advanceTimersByTime(SESSION_END_HOLD_MS - 1)
  expect(isSessionEnding()).toBe(true)
  win.emit('session-end')
  expect(onEnd).toHaveBeenCalledOnce()
  vi.advanceTimersByTime(SESSION_END_HOLD_MS)
  expect(isSessionEnding()).toBe(false)
})

it('supports a window without a query callback and renews the hold', () => {
  vi.useFakeTimers({ now: Date.now() - 120_000 })
  const win = new EventEmitter()
  watchSessionEnd(win, { onEnd: vi.fn() })
  win.emit('query-session-end')
  vi.advanceTimersByTime(SESSION_END_HOLD_MS - 1)
  holdForSessionEnd()
  vi.advanceTimersByTime(1)
  expect(isSessionEnding()).toBe(true)
})
