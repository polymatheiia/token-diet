import { expect, test } from 'claude-code/testing'
import { decide, resumed, turnEnded } from '../hooks/auto'

const a = { goal: '', cycle: 1, idleTurns: 0, errors: 0, handoffAsks: 0 }
const f = { now: 0, busy: false, finished: false, staleHandoff: false, tokens: 50_000, nudge: 150_000, maxCycles: 20, fiveHourBlockedUntil: null, weekBlocked: false }

test('each row of the loop and limits tables', async () => {
  const doing = (auto = {}, facts = {}) => decide({ ...a, ...auto }, { ...f, ...facts }).do
  expect(doing()).toBe('continue')
  expect(doing({}, { staleHandoff: true })).toBe('continue')
  expect(doing({}, { tokens: 160_000 })).toBe('resume')
  expect(doing({}, { tokens: 160_000, staleHandoff: true })).toBe('handoff')
  expect(doing({ handoffAsks: 2 }, { tokens: 160_000, staleHandoff: true })).toBe('stop')
  expect(doing({}, { busy: true, finished: true })).toBe('wait')
  expect(doing({}, { finished: true })).toBe('stop')
  expect(doing({ idleTurns: 3 })).toBe('stop')
  expect(doing({ cycle: 20 }, { tokens: 160_000 })).toBe('stop')
  expect(doing({}, { weekBlocked: true, fiveHourBlockedUntil: 5 })).toBe('stop')
  expect(decide(a, { ...f, fiveHourBlockedUntil: 1000 })).toEqual({ do: 'sleep', until: 61_000 })
})

test('API errors back off then stop; refusal and abort stop', async () => {
  const end = (errors: number, reason: 'error' | 'refusal' | 'aborted') => turnEnded({ ...a, errors }, { reason, changed: false })
  expect([0, 1, 2].map(n => end(n, 'error').retryMs)).toEqual([60_000, 300_000, 900_000])
  expect(end(3, 'error').stop).toBeDefined()
  expect(end(0, 'refusal').stop).toBeDefined()
  expect(end(0, 'aborted').stop).toBeDefined()
  expect(turnEnded({ ...a, idleTurns: 2 }, { reason: 'answer', changed: false }).auto.idleTurns).toBe(3)
  expect(turnEnded({ ...a, idleTurns: 2, errors: 2 }, { reason: 'answer', changed: true }).auto).toMatchObject({ idleTurns: 0, errors: 0 })
})

test('a resume starts the next cycle with fresh counters', async () => {
  expect(resumed({ ...a, goal: 'g', idleTurns: 2, errors: 1, handoffAsks: 2 })).toEqual({ goal: 'g', cycle: 2, idleTurns: 0, errors: 0, handoffAsks: 0 })
})
