# The record and auto mode: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Answered questions and deferred items survive handoffs, and a session can clear and resume by itself.

**Architecture:** Two pure modules (`hooks/record.ts`, `hooks/auto.ts`) hold all the rules, as `handoff.ts` does today. `hooks/register.tsx` does the engine calls. A spike proves the unattended loop is possible before it is built.

**Tech Stack:** Claude Code mod (TypeScript), `claude plugin test`, `claude plugin validate`.

**Spec:** `docs/superpowers/specs/2026-12-13-auto-mode-and-record-design.md`

## Global Constraints

- Work in `~/Projects/token-diet`, branch `auto-mode`. Never in the marketplace clone.
- No push, release or `claude plugin marketplace update` without the owner's say.
- Record: `<config>/token-diet/record/<id>.jsonl`. Report: `<config>/token-diet/auto/<date>-<id>.md`. Neither goes in a project folder.
- A reply is cut at 1000 characters; the message it answered keeps its last 400.
- Above 12000 characters only older replies are shortened; deferred and open entries stay whole.
- Options: `record` (boolean, default true), `autoMaxCycles` (number, default 20).
- Auto mode never answers a permission prompt and never changes the permission mode.
- A hook dispatch has a 10 s budget: never `$.clock.sleep` for a long wait, use `$.clock.every`.
- Baseline: `claude plugin test .` gives 57 pass, 0 fail.

## Review Focus

1. A large pasted prompt with newlines: stored cut, as one line, record still parses (Task 2).
2. A damaged record line: skipped, the rest loads (Task 2).
3. Record file unwritable: the session carries on, one toast (Task 3).
4. The clear is refused during auto mode: stop and report, never loop (Task 5).
5. The model never writes the handoff it is asked for: stop after 2 asks (Task 4).

---

### Task 1: Spike (gate for Tasks 4 and 5)

**Files:**
- Create: `<scratchpad>/spike/` (a throwaway mod, never committed)
- Modify: the spec, section "To verify before building" (record each answer)

- [ ] **Step 1: Write a mod with one command, `/spike`,** that registers a tool `ping`, sets a module variable and a `$.state` value, starts `$.clock.every(60_000, …)`, and from the first tick while idle runs `$.session.load({ messages: [] })` and then `$.prompt.submit`. It logs each step with `$.ui.log`.
- [ ] **Step 2: Owner runs it** from a folder other than `~`: `claude --plugin-dir <spike path>`, with one background `sleep 600` Bash command and one background agent running, then leaves it idle.
- [ ] **Step 3: Record yes or no** for: (1) timer clears and submits; (2) module variable, `$.state`, timer survive the clear; (3) what happens to the background command and agent, and what event or list shows they are still running; (4) the tool is callable as `mcp__<plugin>__ping` and a `tool.call` hook can answer it; (5) the timer still fires after 30 minutes. Longer waits are only proven by the first overnight run.
- [ ] **Step 4: If 1 or 2 is no, stop** and revise the spec's loop with the owner. Tasks 2 and 3 do not depend on the spike.
- [ ] **Step 5: Commit** the spec: `git commit -m "docs: spike results for auto mode"`

### Task 2: Record rules

**Files:**
- Create: `hooks/record.ts`, `tests/record.test.ts`

**Interfaces (Produces):**

```ts
export type Kind = 'reply' | 'answer' | 'deferred' | 'open' | 'closed' | 'finished'
export type Entry = { id: string; t: number; kind: Kind; text: string; asked?: string; closes?: string; cites?: string }
export type Rec = { transcripts: string[]; entries: Entry[] }
export const parseRecord: (text: string) => Rec
export const formatRecord: (rec: Rec) => string          // JSON lines
export const addEntry: (rec: Rec, entry: Omit<Entry, 'id'>) => { rec: Rec; id: string } | { error: string }
export const renderRecord: (rec: Rec, path: string, max?: number) => string   // max 12000
```

- [ ] **Step 1: Write the failing tests**

```ts
import { expect, test } from 'claude-code/testing'
import { addEntry, formatRecord, parseRecord, renderRecord } from '../hooks/record'
import type { Rec } from '../hooks/record'

const add = (rec: Rec, e: Parameters<typeof addEntry>[1]) => {
  const r = addEntry(rec, e)
  if ('error' in r) throw new Error(r.error)
  return r.rec
}
const empty: Rec = { transcripts: [], entries: [] }

test('ids count up, and long multi-line text survives a round trip cut to size', async () => {
  const rec = add(add(empty, { t: 1, kind: 'reply', text: 'a\nb'.repeat(2000), asked: 'q'.repeat(900) }), { t: 2, kind: 'open', text: 'x' })
  expect(rec.entries.map(e => e.id)).toEqual(['R1', 'R2'])
  expect(rec.entries[0]?.text.length).toBe(1000)
  expect(rec.entries[0]?.asked?.length).toBe(400)
  expect(formatRecord(rec).trim().split('\n').length).toBe(2)
  expect(parseRecord(formatRecord(rec))).toEqual(rec)
})

test('a damaged line is skipped', async () => {
  const good = formatRecord(add(empty, { t: 1, kind: 'open', text: 'x' }))
  expect(parseRecord(`{"id":\n${good}nonsense\n`).entries.length).toBe(1)
})

test('closing needs a later reply or answer', async () => {
  let rec = add(add(empty, { t: 1, kind: 'reply', text: 'early' }), { t: 2, kind: 'deferred', text: 'db encryption' })
  for (const cites of ['R1', 'R2', 'R9', undefined]) {
    expect('error' in addEntry(rec, { t: 3, kind: 'closed', text: 'done', closes: 'R2', cites })).toBe(true)
  }
  rec = add(rec, { t: 4, kind: 'reply', text: 'do encryption now' })
  expect('error' in addEntry(rec, { t: 5, kind: 'closed', text: 'lifted', closes: 'R2', cites: 'R3' })).toBe(false)
})

test('trimming shortens old replies and never a deferred item', async () => {
  let rec = add(empty, { t: 1, kind: 'deferred', text: 'D'.repeat(900) })
  for (let i = 0; i < 30; i++) rec = add(rec, { t: 2 + i, kind: 'reply', text: `first ${i}\n${'x'.repeat(800)}` })
  const out = renderRecord(rec, '/cfg/r.jsonl')
  expect(out).toContain('D'.repeat(900))
  expect(out).toContain('first 0')
  expect(out.length).toBeLessThan(14_000)
  expect(out).toContain('/cfg/r.jsonl')
  expect(out).toContain('do not ask an answered question again')
  expect(out).toContain('do not start a deferred item')
})
```

- [ ] **Step 2: Run** `claude plugin test .` Expected: FAIL, `../hooks/record` not found.
- [ ] **Step 3: Implement** the interface above. `renderRecord` lists deferred, then open, then replies and answers oldest first, then the transcript paths; closed items shrink to one line naming the entry that closed them.
- [ ] **Step 4: Run** `claude plugin test .` Expected: 61 pass, 0 fail.
- [ ] **Step 5: Commit** `git commit -m "feat: record rules"`

### Task 3: Record wiring

**Files:**
- Modify: `hooks/register.tsx`, `types/index.d.ts`, `.claude-plugin/plugin.json`, `skills/handoff/SKILL.md`
- Test: `tests/token-diet.test.ts`

**Interfaces:**
- Consumes: Task 2.
- Produces: `appendRecord($, entry): Promise<{ id: string } | { error: string }>` in `register.tsx`; tool `mcp__token-diet__record` with input `{ kind: 'deferred' | 'open' | 'closed' | 'finished', text: string, closes?: string, cites?: string }`; `$.store` key `record:<absolute handoff path>` holding the record id.

- [ ] **Step 1: Write failing tests** with the existing `disk` rig:

| Test name | Do | Assert |
|---|---|---|
| a typed reply is recorded with the message it answered | `turn.complete` with answer `Halt the file?`, then `typed('yes, in memory only')` | one file under `/cfg/token-diet/record/`; entry `reply`, `text` and `asked` as given |
| commands, meta and subagent turns record nothing | a command, an `isMeta` prompt, a `turn.complete` with `agentId` | no record file, or `asked` unaffected |
| an AskUserQuestion choice is recorded | `tool.call` AskUserQuestion answered `B` | entry `answer`, `asked` is the question, `text` is `B` |
| the record tool works at the hard limit and refuses a subagent | measure 96%; call the tool from main, then with `agentId` | first succeeds, second is denied |
| the record cannot be edited | `Write` and `Edit` on the record path | both denied |
| reading a handoff on resume brings its record | write `/repo/HANDOFF.md`, new conversation, `command.run` handoff `resume /repo/HANDOFF.md`, `Read` it | the Read result's context contains the reply text; a second `Read` does not |
| an unwritable record does not stop the session | `fs.write` throws | prompt passes through, one toast |
| record false records nothing | option `record: false` | no record file, tool not registered |

- [ ] **Step 2: Run** `claude plugin test .` Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Keep the last main-loop `turn.complete` answer in a module variable. Answer the record tool at the top of the `tool.call` hook, before the hard-limit guard. Attach the record on `Read` of a handoff path while a resume flag is set (command args or Skill args start with `resume`; cleared at `turn.complete`). The header collects `(await $.session.info()).transcriptPath`. Resolve relative handoff paths with `$.session.cwd()`. Add `Answered` and `Deferred` to the skill's sections and to `SECTIONS` in `hooks/handoff.ts`, and state that `Next` never lists a deferred item.
- [ ] **Step 4: Run** `claude plugin test . && claude plugin validate .` Expected: all pass.
- [ ] **Step 5: Commit** `git commit -m "feat: record replies and deferrals across handoffs"`

### Task 4: Loop decisions

**Files:**
- Create: `hooks/auto.ts`, `tests/auto.test.ts`

**Interfaces (Produces):**

```ts
export type Auto = { goal: string; cycle: number; idleTurns: number; errors: number; handoffAsks: number }
export type Facts = {
  now: number; busy: boolean; finished: boolean; staleHandoff: boolean
  tokens: number; nudge: number; maxCycles: number
  fiveHourBlockedUntil: number | null; weekBlocked: boolean
}
export type Step =
  | { do: 'wait' } | { do: 'handoff' } | { do: 'resume' } | { do: 'continue' }
  | { do: 'sleep'; until: number } | { do: 'stop'; why: string }
export const decide: (a: Auto, f: Facts) => Step
export const turnEnded: (a: Auto, t: { reason: 'answer' | 'aborted' | 'refusal' | 'error'; changed: boolean }) =>
  { auto: Auto; retryMs?: number; stop?: string }
```

Order in `decide`, first match wins: week blocked → stop; 5-hour blocked → sleep until reset + 60 000 ms; busy → wait; finished → stop; `idleTurns >= 3` → stop; `tokens >= nudge`: at `cycle >= maxCycles` → stop, else stale → handoff (`handoffAsks >= 2` → stop), else resume; otherwise continue.

- [ ] **Step 1: Write the failing tests**

```ts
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
```

- [ ] **Step 2: Run** `claude plugin test .` Expected: FAIL, `../hooks/auto` not found.
- [ ] **Step 3: Implement** `decide` and `turnEnded`.
- [ ] **Step 4: Run** `claude plugin test .` Expected: all pass.
- [ ] **Step 5: Commit** `git commit -m "feat: auto mode decisions"`

### Task 5: Auto mode wiring

**Files:**
- Modify: `hooks/register.tsx`, `.claude-plugin/plugin.json`
- Test: `tests/token-diet.test.ts`

**Interfaces:**
- Consumes: Task 3 `appendRecord`; Task 4 `decide`, `turnEnded`; Task 1 findings on state and busy detection.
- Produces: command `token-diet-auto [goal] | off`; `clearAndResume($, path): Promise<boolean>`, taken out of `offerResume`.

- [ ] **Step 1: Write failing tests** with `resumeRig` and `mock.clock`:

| Test name | Assert |
|---|---|
| auto mode clears and resumes without asking | past 150k with a fresh handoff, on idle: no dialog, one `session.load`, one resume run, band has `auto · cycle 2` |
| auto mode submits continue below the threshold | one prompt submitted, containing the goal |
| a question is refused and parked | AskUserQuestion denied; the text says to record it as `open` and continue other work; the same for anything needing approval |
| the 5-hour limit waits for the reset | at 96% nothing is submitted; advance the clock past `resetsAt` + 60 s: cleared and resumed |
| typing or Esc stops it | a composer prompt, or `turn.complete` `aborted`: nothing more is submitted |
| a refused clear stops it | `session.load` returns `skip`: stopped, report written, no second attempt |
| stopping writes the report | file under `/cfg/token-diet/auto/` with cycle count, stop reason, open and deferred entries |

- [ ] **Step 2: Run** `claude plugin test .` Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Drive `decide` from the existing `session.state` idle hook. `busy` comes from `$.agent.list()` plus whatever Task 1 found for background commands. `changed` is set by Write, Edit, NotebookEdit and Bash calls. While auto mode is on, the context nudge says "write the handoff and end your turn" in place of suggesting `/clear`.
- [ ] **Step 4: Run** `claude plugin test . && claude plugin validate .` Expected: all pass.
- [ ] **Step 5: Commit** `git commit -m "feat: auto mode"`

### Task 6: Docs and live check

**Files:**
- Modify: `README.md`, `.claude-plugin/plugin.json` (version `0.7.0`, description)

- [ ] **Step 1: Document** the record, `/token-diet-auto`, both options, and what an overnight run needs: auto permission mode, a machine that does not suspend (`systemd-inhibit --what=sleep:idle:handle-lid-switch claude`; without `handle-lid-switch`, closing the lid still suspends), a terminal left open.
- [ ] **Step 2: Live run** from a folder other than `~`, `contextNudgeTokens` lowered, three cycles, with one answered question and one deferred item. Pass: after cycle 3 neither is asked again nor started. Save the report path in the commit message.
- [ ] **Step 3: Run** `claude plugin test . && claude plugin validate .` Expected: all pass.
- [ ] **Step 4: Commit** `git commit -m "docs: 0.7.0, the record and auto mode"`. Publishing waits for the owner.
