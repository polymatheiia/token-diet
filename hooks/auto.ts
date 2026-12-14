// Auto mode's pure parts: what to do when the session is idle, and what a finished turn means.
// No engine calls here.

export type Auto = {
  goal: string
  cycle: number
  idleTurns: number
  errors: number
  handoffAsks: number
  // This cycle had room for a "continue"; this cycle wrote a file other than a handoff.
  continued?: boolean
  wrote?: boolean
  // Cycles in a row, before this one, that did neither.
  emptyCycles?: number
}
export type Facts = {
  now: number
  busy: boolean
  finished: boolean
  staleHandoff: boolean
  tokens: number
  nudge: number
  maxCycles: number
  fiveHourBlockedUntil: number | null
  weekBlocked: boolean
}
export type Step =
  | { do: 'wait' }
  | { do: 'handoff' }
  | { do: 'resume' }
  | { do: 'continue' }
  | { do: 'sleep'; until: number }
  | { do: 'stop'; why: string }

const RESET_MARGIN_MS = 60_000
const IDLE_TURNS = 3
const HANDOFF_ASKS = 2
const EMPTY_CYCLES = 3
const RETRY_MS = [60_000, 300_000, 900_000]

const stop = (why: string): Step => ({ do: 'stop', why })
const isEmptyCycle = (a: Auto) => a.continued !== true && a.wrote !== true

export const decide = (a: Auto, f: Facts): Step => {
  if (f.weekBlocked) return stop('the weekly limit is reached')
  if (f.fiveHourBlockedUntil !== null) return { do: 'sleep', until: f.fiveHourBlockedUntil + RESET_MARGIN_MS }
  if (f.busy) return { do: 'wait' }
  if (f.finished) return stop('nothing unblocked is left')
  if (a.idleTurns >= IDLE_TURNS) return stop(`${IDLE_TURNS} turns in a row changed no file and ran no command`)
  if (f.tokens < f.nudge) return { do: 'continue' }
  if (a.cycle >= f.maxCycles) return stop(`${f.maxCycles} cycles are done`)
  if (!f.staleHandoff) {
    // Clearing again would repeat a cycle that had no room to work and left nothing behind.
    if (isEmptyCycle(a) && (a.emptyCycles ?? 0) >= EMPTY_CYCLES - 1) {
      return stop(`${EMPTY_CYCLES} cycles in a row filled the context in one turn and wrote no file`)
    }
    return { do: 'resume' }
  }
  if (a.handoffAsks >= HANDOFF_ASKS) return stop(`no handoff was written after ${HANDOFF_ASKS} requests`)
  return { do: 'handoff' }
}

// After a clear and resume: the next cycle, with its counters fresh.
export const resumed = (a: Auto): Auto => ({
  ...a,
  cycle: a.cycle + 1,
  idleTurns: 0,
  errors: 0,
  handoffAsks: 0,
  emptyCycles: isEmptyCycle(a) ? (a.emptyCycles ?? 0) + 1 : 0,
  continued: false,
  wrote: false,
})

export const turnEnded = (
  a: Auto,
  t: { reason: 'answer' | 'aborted' | 'refusal' | 'error'; changed: boolean },
): { auto: Auto; retryMs?: number; stop?: string } => {
  if (t.reason === 'aborted') return { auto: a, stop: 'you interrupted the turn' }
  if (t.reason === 'refusal') return { auto: a, stop: 'the model refused' }
  if (t.reason === 'error') {
    const auto = { ...a, errors: a.errors + 1 }
    const retryMs = RETRY_MS[a.errors]
    return retryMs === undefined ? { auto, stop: `API error ${auto.errors} times in a row` } : { auto, retryMs }
  }
  return { auto: { ...a, errors: 0, idleTurns: t.changed ? 0 : a.idleTurns + 1 } }
}
