# token-diet 0.6.0: one-click resume, slim with its data, band wrap fix

Date: 2026-12-05. Size: small change (three independent parts, one release). Approved by the user 2026-12-05.

## Intent

Remove manual steps that cost the user time or go wrong:

1. Clearing and resuming takes two typed commands, and `resume` without a path can land on the wrong
   handoff unless the user copied the path.
2. `/token-diet:slim` only sees the full picture if the user first runs `/context all` and
   `/token-diet-usage` and pastes both.
3. In a terminal that is not fullscreen, the band above the prompt breaks each segment into its own
   two-line column (`ctx` / `41k/1.0M`, `start` / `33k`, ...).

## Goals

- After a turn that wrote this session's handoff, one dialog: clear and resume from that exact file,
  or continue here.
- `/token-diet:slim` alone carries the `/context all` breakdown and the usage report.
- The band stays readable at any width: whole segments, wrapped onto a second row when needed.

## Non-goals

- No dialog for the hard-limit automatic handoff (a resumed session would be blocked by the same limit).
- No change to `resume` without a path (still lists candidates and asks).
- No clear without the user's click.

## Approaches

- **Part 1, when to ask** (user picked): after any turn that wrote this session's handoff, whether
  the user asked for it or a context nudge prompted it. Rejected: only after a user-asked handoff
  (still two commands at nudges); also at a nudge with no handoff (asks before a clean stopping point).
- **Part 1, mechanism:** a mod dialog (`$.ui.ask`) plus `$.session.load({ messages: [] })` (= `/clear`)
  plus `$.command.run` of the handoff resume. One sensible way: the model cannot clear the
  conversation, and a mod knows the exact path.
- **Part 2:** append the data to the slim skill's text in the existing `skill.prompt` hook, as is
  already done for the handoff path. Rejected: a registered tool the model calls (an extra
  step and a tool schema in every session's context).
- **Part 3:** pack segments into rows ourselves by `e.props.bodyColumns` (a pure function, unit-tested).
  Rejected: `flexWrap="wrap"` + `flexShrink={0}` (simpler, but a wrapped row starts with ` · `, and
  the test harness cannot render to a width, so it could not be tested).

## Design

### 1. One-click clear and resume

- Trigger: the existing main-loop branch in `tool.call` that records a Write/Edit of this session's
  own handoff (`handoffAtom`, `wrote`) also sets a module variable `offer = path`.
- On `session.state` with `status: 'idle'` and `offer` set: take `offer`, then skip if any tracked
  window is at or above `hardLimitPercent`. Otherwise
  `$.ui.ask("Handoff written to <path>. Clear the conversation and resume from it?", ["Clear and resume", "Continue here"])`.
- "Clear and resume": `$.session.load({ messages: [] })`, then
  `$.command.run({ command: 'token-diet:handoff', args: 'resume <path>' })`. If `command.run` rejects:
  `$.prompt.submit` of the same text. If that also fails, `$.prompt.fill` it (one Enter) and toast why.
- "Continue here", Esc or free text: nothing. *Builder's call:* the next offer needs the handoff to be
  written again with at least 20k tokens of growth since this answer (reuses `FRESH_TOKENS`), so
  small re-edits in one long session do not re-ask.
- *Builder's call:* any main-loop tool call other than `Read` after the handoff write, in the same
  turn, cancels the offer: the handoff no longer covers that later work, and clearing would lose it.
- Option `resumeOffer` (boolean, default true) in `plugin.json` to turn it off.
- `skills/handoff/SKILL.md` step 4: reply with the path, say token-diet will offer to clear and
  resume when the turn ends, and keep the manual `/token-diet:handoff resume <path>` line as a fallback.
- **Unverified, checked first by a throwaway spike:** `$.ui.ask` opens from a `session.state` idle
  hook; `$.session.load({ messages: [] })` succeeds right after the dialog closes; `$.command.run`
  runs a plugin skill command with args. If one fails, stop and bring it back to the user.
- **Spike result (2026-12-05, two live runs):** `$.ui.ask` opens from the idle `session.state` hook;
  `$.session.load({ messages: [] })` clears (new session id); `$.command.run({ command:
  'token-diet:handoff', args: 'resume <path>' })` starts the resume, and the fresh conversation read the
  file and followed it. But a `command.run` ~60 ms after the load was once rejected ("no command named
  /token-diet:handoff"); ~400 ms after it succeeded. So: retry `command.run` after 300 ms and 1500 ms
  before falling back. `$.prompt.submit` refuses any text starting with `/` (host check), so it is
  dropped from the chain: `command.run` (with retries), then `$.prompt.fill` + toast.

### 2. Slim gets its data

- In `skill.prompt`, when the skill is token-diet's `slim`, append a `[token-diet] Startup data` block:
  - From `$.session.usage({ breakdown: 'full' })`: `categories`, `systemTools`, `deferredBuiltinTools`,
    `mcpTools` (grouped by server: total, then each tool), `skills`, `memoryFiles`, `agents`.
    One `name tokens` line each, sorted descending; entries under 100 tokens folded into one
    `N others, M tokens` line per group.
  - The `/token-diet-usage` report for 7 days (existing `usageReport`).
  - If `full` fails, use `summary`, labelled estimated. If both fail, say so in the block.
- `skills/slim/SKILL.md` step 1.1: use the appended block; ask the user for `/context` only when the
  block says the breakdown is missing. Note that the `Messages` category is this conversation, not startup.

### 3. Band wrap fix

- Root cause: the band is one row `Box` of sibling `Text`s; when their total width exceeds
  `e.props.bodyColumns`, flex layout shrinks every `Text` and each wraps inside its own column.
- Fix: build the band as a list of segments (text + colour), pack them into rows with a pure
  `packRows(segments, width)` (separator ` · ` only between segments on the same row), render a
  column `Box` of row `Box`es. A segment wider than the whole width gets `wrap="truncate-end"`.
- Unit tests for `packRows`: fits on one row, wraps at a segment boundary with no leading separator,
  one over-long segment.

## Verification

`tsc -p .`, `claude plugin validate .`, `claude plugin test .` all pass. Then the user checks, in a live
session: the dialog after a handoff and the resumed session reading the right file; `/token-diet:slim`
producing its table without pastes; the band in a narrow terminal. Release as 0.6.0 (README, `plugin.json`).

## Left to the builder

Exact wording of the block headings, the folding threshold if 100 tokens proves noisy, test layout.
