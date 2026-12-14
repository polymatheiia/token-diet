# token-diet: the record and auto mode (design)

Date: 2026-12-13. Base: 0.6.0 (`0c2c88a`).

## Intent

Let a session run unattended, for example overnight: hand off, clear, resume, repeat.
This is only useful if handoffs stop losing what was settled. Today a resumed session
re-asks answered questions and picks up deferred items. The same happens in manual
handoffs, so the fix applies to both.

## Goals

- An answered question or a deferred item survives any number of handoffs.
- Auto mode runs several clear-and-resume cycles with nobody at the keyboard.
- In the morning there is a short account: what was done, why it stopped, what needs you.

## Non-goals

- Answering permission prompts or changing the permission mode. An overnight run
  needs Claude Code's own auto permission mode; a prompt still stalls the session.
- Keeping the machine awake. Suspend pauses the run.
- Surviving a closed terminal or a reboot.
- Running past the weekly limit.

## Anti-goals

- Auto mode doing something you would have been asked about first (push, send, delete).
- Starting deferred work.
- A loop that burns usage while achieving nothing.

## Approaches

| | What it is | Trade-off |
|---|---|---|
| A. Better template | `Answered` and `Deferred` sections in the handoff | Small. Depends on the model copying them on every rewrite. |
| **B. Record the model cannot rewrite** (chosen) | The mod saves your replies; the model can only add deferrals | More code, a few thousand tokens per resume. A rewrite cannot erase it. |
| C. Compact instead of clear | `$.session.compact` between cycles | Least code. Still a summary, so the same loss. |

B also takes the two sections from A, so the handoff stays readable on its own.

## Part 1: the record

Always on, in manual sessions too (`record: false` turns it off).

**Where.** `<config>/token-diet/record/<id>.jsonl`, not in the project: it holds your
words verbatim and must not end up in a commit. `$.store` maps a handoff's absolute
path to its record, so a resume finds it.

**What goes in.** Every entry has an id (`R1`, `R2`, ...) and a time.

| Kind | Written by | Content |
|---|---|---|
| `reply` | mod | Your typed prompt, plus the end of the message it answered. Commands are skipped. |
| `answer` | mod | An AskUserQuestion question and your choice. |
| `deferred` | model, via the `mcp__token-diet__record` tool | Something put off, and until when. |
| `open` | model | A question waiting for you. |
| `closed` | model | Ends a `deferred` or `open` entry. Must cite a `reply` or `answer` id newer than it; the mod rejects it otherwise. |
| `finished` | model | Nothing unblocked is left; auto mode stops. |

The model has no way to edit or remove an entry through the mod. Writes and Edits to
the record are denied. A Bash command could still alter the file; this is not a
security boundary.

**Reading it back.** On `handoff resume`, the mod attaches the record to the
result of reading the handoff, so loading it does not depend on the model choosing to. Instructions with it:
do not ask an answered question again; do not start a deferred item.

**Size.** Deferred and open entries are always whole. Above 12,000 characters, older
replies are cut to their first line with the record path to read the rest. The file
itself is never trimmed. Its header lists the transcript path of every session in
the chain, so anything missing from both can still be searched for.

**Handoff skill.** Gains `Answered` and `Deferred` sections. `Next` must not list a
deferred item.

## Part 2: auto mode

**Start and stop.** `/token-diet-auto [goal]` starts, `/token-diet-auto off` stops.
The band shows `auto · cycle 3`. Typing any other prompt or pressing Esc stops it.

**The loop**, driven when the session goes idle:

1. Background agents or commands still running: wait.
2. The model recorded `finished`, or nothing unblocked is left: stop.
3. Context is past `contextNudgeTokens`: ask for a handoff if the last one is older
   than the last work; otherwise clear, then resume (no dialog).
4. Otherwise: submit "continue".

**Questions.** AskUserQuestion is denied with: record it as `open`, carry on with
work that does not depend on it. The same applies to anything that needs your
approval.

**Limits.**

| Event | Behaviour |
|---|---|
| 5-hour hard limit | Handoff (existing guard), then a timer checks each minute and resumes after the reset. |
| Weekly hard limit | Stop. |
| API error | Retry after 1, 5 and 15 minutes, then stop. |
| Refusal | Stop. |
| 3 turns in a row with no file change and no command run | Stop. |
| 20 cycles (`autoMaxCycles`) | Stop. |

**Report.** On stop, the mod writes `<config>/token-diet/auto/<date>-<id>.md`: the
cycles, the stop reason, open questions and deferred items. It shows the path in a
notification.

## Verified before building (spike, 2026-12-13/14)

1. **Yes.** A timer callback cleared the conversation with `$.session.load({ messages: [] })`
   and submitted a prompt while idle. The clear starts a new session id and transcript.
2. **Partly.** Module variables and `$.clock.every` survive the clear. `$.state` does not:
   it is per session and reads empty afterwards. So the loop keeps its own state (on/off,
   goal, cycle, counters, handoff path) in module variables. A hot reload of the mod
   drops them and stops auto mode.
3. A background agent and a background Bash command both survived the clear, and their
   notifications arrived in the new session. `$.agent.list()` lists the agent, not the
   Bash command. An agent waiting on its own background job showed `status: 'waiting'`
   with `taskStatus: 'completed'`, so `taskStatus` alone does not mean finished. Bash
   commands must be tracked from the tool result's `backgroundTaskId` and the
   `<task-notification>` prompt.
4. **Yes** for calling and answering a registered tool through a `tool.call` hook. The
   95% exemption is left to the tests.
5. **Yes, with a limit.** The timer ran about 25 idle minutes, stopped during 12 hours of
   suspend and fired on wake. A longer wait while awake is left to the first overnight run.
   Deadlines must be compared with the wall clock, not counted in ticks.

## Testing

- `claude plugin test .` for the record rules and each row of the loop and limits
  tables, with a fake clock.
- Live: a three-cycle run with `contextNudgeTokens` lowered, with one answered
  question and one deferred item that must survive all three.
- Run from a folder other than `~`: `~/.claude/settings.json` disables the inline copy.

## Left to the builder

Module layout, exact wording of notes, record file format.
