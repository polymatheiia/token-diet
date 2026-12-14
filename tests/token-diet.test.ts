import type { SessionContextBreakdown, UsageUnit } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'
import { packRows } from '../hooks/band'
import { SLIM_BLOCK_MAX } from '../hooks/breakdown'
import { parseRecord } from '../hooks/record'
import { clearThenResume, startResume } from '../hooks/resume'

const T0 = Date.parse('2026-11-21T12:00:00Z')
const MIN = 60_000
const why = (r: object) => String((r as { deny?: string; text?: string }).deny ?? (r as { text?: string }).text ?? '')
const notes = (r: object) => ((r as { context?: readonly string[] }).context ?? []).join('\n')

const slash = (command: string, args = '') => ({ command, args, origin: { kind: 'composer' as const }, presentation: { isFullscreen: false, columns: 100 } })

const typed = (text: string) => ({ text, wait: false, origin: { kind: 'composer' as const } })

const measure = (tokens: number, fiveHour: number, weekly = 10) => ({
  context: { tokens, window: 1_000_000, percent: Math.round(tokens / 10_000) },
  rateLimits: [
    { kind: 'five_hour', percentUsed: fiveHour, resetsAt: '2026-11-21T16:40:00Z' },
    { kind: 'seven_day', percentUsed: weekly, resetsAt: '2026-11-25T08:00:00Z' },
  ],
  changed: ['context', 'rateLimits'] as UsageUnit[],
})

test('at the hard limit only the handoff file can be written', async ($, on) => {
  const ran: string[] = []
  mock.clock(on, { now: T0 })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  on('tool.call', (_, e) => (ran.push(e.tool), { result: {} }))

  await $.session.measure(measure(50_000, 96))

  const bash = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(bash.isError === true || bash.deny !== undefined).toBe(true)

  await $.tool.call({ tool: 'Write', file_path: '/repo/HANDOFF.md', content: 'x' })
  await $.tool.call({ tool: 'Write', file_path: '/repo/docs/handoff/2026-11-21.md', content: 'x' })
  expect(ran).toEqual(['Write', 'Write'])
})

// The engine raises agent.spawn inside the Agent call: the model is decided there, and the call's
// own input stays as the permission check saw it.
const spawnRig = ($: Parameters<TestBody>[0], on: Parameters<TestBody>[1]) => {
  const seen = { asked: [] as (string | undefined)[], ran: [] as (string | undefined)[] }
  on('agent.spawn', (_, e) => (seen.ran.push(e.model), { model: e.model ?? 'inherit', agentId: 'a1' }))
  on('tool.call', async (_, e) => {
    if (e.tool === 'Agent') {
      seen.asked.push(e.model)
      await $.agent.spawn({ prompt: e.prompt, description: e.description, subagentType: e.subagent_type ?? 'general-purpose', model: e.model, tool_use_id: e.tool_use_id } as never)
    }
    return { result: {} }
  })
  return seen
}

test('general subagents are moved to sonnet unless the prompt names opus', async ($, on) => {
  mock.clock(on, { now: T0 })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  const seen = spawnRig($, on)

  await $.prompt.submit(typed('build the lanes'))
  await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'p' })
  await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'p', model: 'opus' })
  await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'p', subagent_type: 'web-fetch' })

  await $.prompt.submit(typed('review this with opus please'))
  await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'p', model: 'opus' })

  expect(seen.ran).toEqual(['sonnet', 'sonnet', undefined, 'opus'])
})

test('the model changes at the spawn, never in the Agent call, and only for Agent calls', async ($, on) => {
  mock.clock(on, { now: T0 })
  on('ui.toast', () => ({ value: undefined }))
  const seen = spawnRig($, on)

  await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'p' })
  await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'p', model: 'fable' })
  await $.agent.spawn({ prompt: 'another plugin starts one', subagentType: 'general-purpose' } as never)

  expect(seen.asked).toEqual([undefined, 'fable'])
  expect(seen.ran).toEqual(['sonnet', 'sonnet', undefined])
})

test('crossing the context threshold queues one note, delivered once', async ($, on) => {
  const contexts: (readonly string[] | undefined)[] = []
  mock.clock(on, { now: T0 })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  on('prompt.submit', (_, e) => (contexts.push(e.context), { text: e.text, context: e.context }))
  on('tool.call', () => ({ result: {} }))

  await $.session.measure(measure(160_000, 20))
  await $.session.measure(measure(170_000, 20))

  await $.prompt.submit(typed('next'))
  await $.prompt.submit(typed('again'))

  expect(contexts[0]?.length).toBe(1)
  expect(contexts[0]?.[0]).toContain('160k')
  expect(contexts[1] ?? []).toEqual([])
})

test('the soft limit note arrives mid-turn on a tool result', async ($, on) => {
  mock.clock(on, { now: T0 })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  on('tool.call', () => ({ result: {} }))

  await $.session.measure(measure(20_000, 81))
  const first = await $.tool.call({ tool: 'Bash', command: 'ls' })
  const second = await $.tool.call({ tool: 'Bash', command: 'ls' })

  expect('context' in first ? first.context?.[0] : '').toContain('5h usage is at 81%')
  expect('context' in second ? second.context ?? [] : []).toEqual([])
})

test('a hard-limit reading whose window has reset no longer blocks', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  on('tool.call', () => ({ result: {} }))

  await $.session.measure(measure(50_000, 96))
  expect(why(await $.tool.call({ tool: 'Bash', command: 'ls' }))).toContain('token-diet')

  await clock.set(Date.parse('2026-11-21T16:41:00Z'))
  expect(why(await $.tool.call({ tool: 'Bash', command: 'ls' }))).toBe('')
})

test('at the hard limit a subagent is told to stop, not to write the handoff', async ($, on) => {
  mock.clock(on, { now: T0 })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  on('tool.call', () => ({ result: {} }))

  await $.session.measure(measure(50_000, 96))
  const sub = why(await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'a1' }))
  expect(sub).toContain('Stop')
  expect(sub).not.toContain('write it')
  expect(why(await $.tool.call({ tool: 'Bash', command: 'ls' }))).toContain('write it')
})

test('an explicit strong model is downgraded with a note; a negated mention is no opt-in', async ($, on) => {
  mock.clock(on, { now: T0 })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  const seen = spawnRig($, on)

  await $.prompt.submit(typed("run the branch review, don't use opus"))
  const explicit = await $.tool.call({ tool: 'Agent', description: 'Branch review', prompt: 'p', model: 'fable' })
  const plain = await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'p' })

  await $.prompt.submit(typed('no opus or fable for the lanes'))
  await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'p', model: 'opus' })
  await $.prompt.submit(typed('use opus for the review, not fable'))
  await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'p', model: 'opus' })

  expect(seen.ran).toEqual(['sonnet', 'sonnet', 'sonnet', 'opus'])
  expect(notes(explicit)).toContain('ran on sonnet, not fable')
  expect(notes(explicit)).toContain('Do not retry')
  expect(notes(plain)).toBe('')
})

test('keepStrongFor leaves matching agents on the model they asked for', { options: { keepStrongFor: 'security, branch review' } }, async ($, on) => {
  mock.clock(on, { now: T0 })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  const seen = spawnRig($, on)

  await $.tool.call({ tool: 'Agent', description: 'Branch review of #12', prompt: 'p', model: 'fable' })
  await $.tool.call({ tool: 'Agent', description: 'Fix lane', prompt: 'p', model: 'opus' })
  expect(seen.ran).toEqual(['fable', 'sonnet'])
})

test('past the spawn gate the main loop cannot start agents until the handoff is written', async ($, on) => {
  const ran: string[] = []
  mock.clock(on, { now: T0 })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  on('tool.call', (_, e) => (ran.push(e.tool), { result: {} }))

  await $.session.measure(measure(310_000, 20))
  const gated = why(await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'p' }))
  expect(gated).toContain('HANDOFF.md')
  expect(gated).toContain('Write or Edit')

  await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'p', agentId: 'a1' })
  await $.tool.call({ tool: 'Write', file_path: '/repo/HANDOFF.md', content: 'x' })
  await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'p' })
  expect(ran).toEqual(['Agent', 'Write', 'Agent'])

  await $.session.measure(measure(470_000, 20))
  expect(why(await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'p' }))).toContain('HANDOFF.md')
})

test('spawnGateTokens 0 turns the gate off', { options: { spawnGateTokens: 0 } }, async ($, on) => {
  mock.clock(on, { now: T0 })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  on('tool.call', () => ({ result: {} }))

  await $.session.measure(measure(610_000, 20))
  expect(why(await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'p' }))).toBe('')
})

test('a fast burn warns before the soft limit, and the soft limit still fires later', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  on('tool.call', () => ({ result: {} }))

  await $.session.measure(measure(20_000, 50))
  expect(notes(await $.tool.call({ tool: 'Bash', command: 'ls' }))).toBe('')

  await clock.advance(4 * MIN)
  await $.session.measure(measure(20_000, 70))
  const early = notes(await $.tool.call({ tool: 'Bash', command: 'ls' }))
  expect(early).toContain('5h usage is at 70%')
  expect(early).toContain('about 5 min')

  await clock.advance(1 * MIN)
  await $.session.measure(measure(20_000, 81))
  expect(notes(await $.tool.call({ tool: 'Bash', command: 'ls' }))).toContain('5h usage is at 81%')
})

test('with a handoffs folder each session gets its own file, and other files there do not count', async ($, on) => {
  const ran: string[] = []
  mock.clock(on, { now: T0 })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('fs.exists', (_, e) => ({ value: /(^|\/)handoffs$/.test(e.path) }))
  on('ui.toast', () => ({ value: undefined }))
  on('tool.call', (_, e) => (ran.push(e.tool), { result: {} }))

  await $.session.measure(measure(310_000, 20))
  const gated = why(await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'p' }))
  const tag = /handoffs\/2026-11-21-<topic>-([0-9a-f]{8})\.md/.exec(gated)?.[1] ?? 'none'
  expect(tag).not.toBe('none')

  await $.tool.call({ tool: 'Write', file_path: '/p/handoffs/api-spec.md', content: 'x' })
  await $.tool.call({ tool: 'Write', file_path: '/p/handoffs/2026-11-21-other-0a1b2c3e.md', content: 'x' })
  expect(why(await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'p' }))).toContain(tag)

  const mine = `/p/handoffs/2026-11-21-gate-${tag}.md`
  await $.tool.call({ tool: 'Write', file_path: mine, content: 'x' })
  await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'p' })
  expect(ran).toEqual(['Write', 'Write', 'Write', 'Agent'])

  // Later notes name the exact file this session wrote.
  await $.session.measure(measure(470_000, 20))
  expect(why(await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'p' }))).toContain(mine)
})

test('a resumed handoff becomes the file of this session, and the skill is told the path', async ($, on) => {
  mock.clock(on, { now: T0 })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('fs.exists', (_, e) => ({ value: /(^|\/)handoffs$/.test(e.path) }))
  on('ui.toast', () => ({ value: undefined }))
  on('tool.call', () => ({ result: {} }))
  on('skill.prompt', (_, e) => ({ text: e.text }))

  // Reading a peer's handoff outside the handoff skill adopts nothing.
  await $.tool.call({ tool: 'Read', file_path: '/p/handoffs/2026-11-20-peer-9f8e7d6c.md' })

  const fresh = await $.skill.prompt({ skill: 'token-diet:handoff', text: 'body', frontmatter: {}, source: 'plugin', pluginName: 'token-diet' })
  expect(fresh.text).toMatch(/handoff file: handoffs\/2026-11-21-<topic>-[0-9a-f]{8}\.md/)

  const theirs = '/p/handoffs/2026-11-20-billing-0a1b2c3e.md'
  await $.tool.call({ tool: 'Read', file_path: theirs })
  const resumed = await $.skill.prompt({ skill: 'token-diet:handoff', text: 'body', frontmatter: {}, source: 'plugin', pluginName: 'token-diet' })
  expect(resumed.text).toContain(`handoff file: ${theirs}`)

  const other = await $.skill.prompt({ skill: 'commit', text: 'body', frontmatter: {}, source: 'plugin', pluginName: 'other' })
  expect(other.text).toBe('body')
})

test('the band draws on terminal and desktop: projection while fresh, no window that has reset', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  const band = { plugin: 'token-diet', component: 'AbovePrompt', props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 4, bodyColumns: 100, scroll: { offset: 0, bodyRows: 20 }, view: {} } } as const

  await $.session.measure(measure(230_000, 50))
  await clock.advance(4 * MIN)
  await $.session.measure(measure(230_000, 62))

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...band, surface })
    expect(await ui.find({ type: 'Text', text: /ctx 230k/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /5h 62%/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /95% in 11m/ })).toBeDefined()
    // 76 of the week's 168 hours are gone: 10% so far is 22% by the reset.
    expect(await ui.find({ type: 'Text', text: /wk 10% \(pace 22%\)/ })).toBeDefined()
    await ui.unmount()
  }

  // Over pace: 60% with 45% of the week gone would pass 100% before the reset.
  await $.session.measure(measure(230_000, 62, 60))
  const over = await $.ui.mount({ ...band, surface: 'terminal' })
  expect(await over.find({ type: 'Text', text: /wk 60% \(pace 133%\)/ })).toBeDefined()
  await over.unmount()

  await clock.set(Date.parse('2026-11-21T16:41:00Z'))
  const later = await $.ui.mount({ ...band, surface: 'terminal' })
  expect(await later.find({ type: 'Text', text: /ctx 230k/ })).toBeDefined()
  expect(await later.find({ type: 'Text', text: /wk 60%/ })).toBeDefined()
  expect(await later.find({ type: 'Text', text: /5h/ })).toBeUndefined()
  expect(await later.find({ type: 'Text', text: /95% in/ })).toBeUndefined()
  await later.unmount()
})

const texts = (rows: ReturnType<typeof packRows>) => rows.map(r => r.map(s => s.text))

test('packRows keeps everything on one row when it fits', async () => {
  const rows = packRows([{ text: 'ctx 41k/1.0M' }, { text: 'start 33k' }], 100)
  expect(texts(rows)).toEqual([['ctx 41k/1.0M', '  ·  start 33k']])
})

test('packRows moves a whole segment to the next row with no leading separator', async () => {
  const rows = packRows([{ text: 'ctx 41k/1.0M' }, { text: 'start 33k' }, { text: '5h 25% → 15:50 (4h14)' }], 30)
  expect(texts(rows)).toEqual([['ctx 41k/1.0M', '  ·  start 33k'], ['5h 25% → 15:50 (4h14)']])
  expect(rows.flat().some(s => s.isCut)).toBe(false)
})

test('packRows cuts a segment wider than the whole band', async () => {
  const rows = packRows([{ text: 'wk 52% (pace 57%)', color: 'yellow' }], 10)
  expect(rows).toEqual([[{ text: 'wk 52% (pace 57%)', color: 'yellow', isCut: true }]])
})

test('a narrow band wraps by whole segments, and a wide one stays on one row', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  const band = (bodyColumns: number) => ({ plugin: 'token-diet', component: 'AbovePrompt', surface: 'terminal', props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 4, bodyColumns, scroll: { offset: 0, bodyRows: 20 }, view: {} } } as const)
  await $.session.measure(measure(230_000, 50))
  await clock.advance(4 * MIN)
  await $.session.measure(measure(230_000, 62))

  const narrow = await $.ui.mount(band(40))
  expect(await narrow.find({ type: 'Text', text: /^ctx 230k\/1\.0M$/ })).toBeDefined()
  const row1 = await narrow.find({ type: 'Box', key: 'row-1' })
  expect(row1).toBeDefined()
  expect(row1?.text.startsWith('  ·  ')).toBe(false)
  for (const t of await narrow.findAll({ type: 'Text' })) expect(t.text.length).toBeLessThanOrEqual(40)
  await narrow.unmount()

  // Narrower than one segment: that segment is cut at the edge, nothing throws.
  const tiny = await $.ui.mount(band(10))
  expect((await tiny.find({ type: 'Text', text: /^ctx 230k/ }))?.props.wrap).toBe('truncate-end')
  expect(await tiny.find({ type: 'Box', key: 'row-1' })).toBeDefined()
  await tiny.unmount()

  const wide = await $.ui.mount(band(200))
  expect(await wide.find({ type: 'Box', key: 'row-0' })).toBeDefined()
  expect(await wide.find({ type: 'Box', key: 'row-1' })).toBeUndefined()
  await wide.unmount()
})

// A config folder in memory: what the plugin wrote, by path.
const disk = (on: Parameters<TestBody>[1], files: Record<string, string> = {}, there?: RegExp, refuses?: RegExp) => {
  on('env.get', (_, e) => ({ value: e.name === 'CLAUDE_CONFIG_DIR' ? '/cfg' : undefined }))
  on('fs.exists', (_, e) => ({ value: e.path in files || (there?.test(e.path) ?? false) }))
  on('fs.read', (_, e) => {
    const text = files[e.path]
    if (text === undefined) throw new Error('ENOENT')
    return { value: text }
  })
  on('fs.write', (_, e) => {
    if (refuses?.test(e.path)) throw new Error('EACCES')
    files[e.path] = e.text
    return { value: undefined }
  })
  on('fs.list', (_, e) => ({
    value: Object.keys(files)
      .filter(path => path.startsWith(`${e.path}/`))
      .map(path => ({ name: path.slice(e.path.length + 1), kind: 'file' as const, size: files[path]?.length ?? 0, mtimeMs: T0, isLink: false })),
  }))
  return files
}

const stepUsage = (model: string, input: number, output: number, read: number, write1h: number) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: read,
  cache_creation_input_tokens: write1h,
  ephemeral_5m_input_tokens: 0,
  ephemeral_1h_input_tokens: write1h,
  model,
})

test('each reading with news is logged with the tokens every model call used since the last one', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const files = disk(on)
  const calls = [stepUsage('claude-fable-5-2', 2, 300, 40_000, 12_000), stepUsage('claude-sonnet-5-5', 5, 50, 0, 30_000)]
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: calls[e.index] ?? null }
  })
  const step = async (index: number, agentId?: string) => {
    for await (const _chunk of $.turn.step({ turnId: 't1', index, model: 'm', messageCount: 1, ...(agentId === undefined ? {} : { agentId }) })) void _chunk
  }

  await step(0)
  await step(1, 'a1')
  await $.session.measure(measure(40_000, 11))
  const [path] = Object.keys(files)
  expect(path).toMatch(/^\/cfg\/token-diet\/usage\/2026-11-21-[0-9a-f]{8}\.jsonl$/)
  const first = JSON.parse(files[path ?? ''] ?? '')
  expect(first).toEqual({
    t: T0,
    five: [11, '2026-11-21T16:40:00Z'],
    wk: [10, '2026-11-25T08:00:00Z'],
    ctx: 40_000,
    d: { 'claude-fable-5-2': [2, 300, 40_000, 0, 12_000], 'claude-sonnet-5-5': [5, 50, 0, 0, 30_000] },
    start: 40_000,
  })

  // Nothing spent and no window moved: no line. A window that moved: one more line, appended.
  await clock.advance(MIN)
  await $.session.measure(measure(40_000, 11))
  await $.session.measure(measure(40_000, 12))
  const lines = (files[path ?? ''] ?? '').trim().split('\n')
  expect(lines.length).toBe(2)
  expect(JSON.parse(lines[1] ?? '')).toEqual({ t: T0 + MIN, five: [12, '2026-11-21T16:40:00Z'], wk: [10, '2026-11-25T08:00:00Z'], ctx: 40_000, start: 40_000 })
})

test('usageLog off writes nothing', { options: { usageLog: false } }, async ($, on) => {
  mock.clock(on, { now: T0 })
  const files = disk(on)
  on('session.measure', (_, e) => ({ changed: e.changed }))
  await $.session.measure(measure(40_000, 11))
  expect(Object.keys(files)).toEqual([])
})

// Four 5-hour windows of six stretches each, across two session files, in which every point
// costs half a dollar of fresh tokens or a dollar of cache reads (at Sonnet 5.5 list prices).
const syntheticLog = () => {
  const files: Record<string, string> = {}
  for (let w = 0; w < 4; w++) {
    const resets = new Date(T0 - (4 - w) * 5 * 60 * MIN).toISOString()
    let t = Date.parse(resets) - 4 * 60 * MIN
    let p = 3
    const rows = [{ t, five: [p, resets] }]
    for (let i = 0; i < 6; i++) {
      const fresh = 2 + ((i * 7 + w * 3) % 5)
      const read = 1 + ((i * 3 + w) % 4)
      p += 2 * fresh + read
      t += 20 * MIN
      rows.push({ t, five: [p, resets], d: { 'claude-sonnet-5-5': [fresh * 500_000, 0, read * 10_000_000, 0, 0] } } as never)
    }
    const path = `/cfg/token-diet/usage/2026-11-2${w % 2}-0000000${w % 2}.jsonl`
    files[path] = (files[path] ?? '') + rows.map(row => JSON.stringify(row)).join('\n') + '\n'
  }
  return files
}

test('the usage report gives the weight of cache reads once the log can carry one', async ($, on) => {
  mock.clock(on, { now: T0 })
  disk(on, syntheticLog())
  const full = await $.command.run(slash('token-diet-usage'))
  expect(full.isTextDisplayOnly).toBe(true)
  expect(full.text).toContain('2 session files')
  expect(full.text).toContain('weighs cache reads: 0.50 ± 0.00 of their API price')
  expect(full.text).toContain('from 24 stretches')
  expect(full.text).toContain('another Claude Code profile')
})

test('a thin usage log is reported as inconclusive', async ($, on) => {
  mock.clock(on, { now: T0 })
  const all = syntheticLog()
  const [path, text] = Object.entries(all)[0] ?? ['', '']
  disk(on, { [path]: text.split('\n').slice(0, 5).join('\n') })
  const thin = await $.command.run(slash('token-diet-usage', '3'))
  expect(thin.text).toContain('last 3 days')
  expect(thin.text).toContain('inconclusive')
  expect(thin.text).not.toContain('of their API price')
})

const HANDOFF_REPLY = [
  'slug: Billing Export!',
  '# Handoff: billing export (2026-11-21)',
  '## Goal',
  '- ship the export',
  '## Done',
  '- parser, commit abc1234',
  '## In progress',
  '- branch export-csv',
  '## In flight',
  'None',
  '## Deliverables',
  'None',
  '## Decisions',
  '- CSV only',
  '## Next',
  '1. run the tests',
].join('\n')

// Answers the fork the way a session does, and counts the forks.
const forks = (on: Parameters<TestBody>[1], text: string) => {
  const asked: { prompt: string; effort?: string }[] = []
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('model.fork', (_, e) => {
    asked.push(e)
    return { value: { isAnswered: true as const, text, usage: { input_tokens: 40, output_tokens: 400, cache_read_input_tokens: 200_000, cache_creation_input_tokens: 0 } } }
  })
  return asked
}

test('at the hard limit the plugin writes the handoff itself, once, into a file of its own', async ($, on) => {
  const ran: string[] = []
  mock.clock(on, { now: T0 })
  const files = disk(on, {}, /(^|\/)handoffs$/)
  const asked = forks(on, HANDOFF_REPLY)
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  on('tool.call', (_, e) => (ran.push(e.tool), { result: {} }))

  await $.session.measure(measure(210_000, 96))
  // Two tool calls of one step are both denied and share the one fork.
  const [first, second] = await Promise.all([$.tool.call({ tool: 'Bash', command: 'ls' }), $.tool.call({ tool: 'Bash', command: 'pwd' })])
  expect(asked.length).toBe(1)
  expect(asked[0]?.effort).toBeUndefined()
  expect(asked[0]?.prompt).toContain('## In flight')

  const path = Object.keys(files).find(name => /handoffs\//.test(name)) ?? ''
  expect(path).toMatch(/handoffs\/2026-11-21-billing-export-[0-9a-f]{8}\.md$/)
  expect(files[path]).toContain('# Handoff: billing export')
  expect(files[path]).toContain('## Next\n1. run the tests')
  expect(files[path]).not.toContain('slug:')
  expect(files[path]).toContain('Written by token-diet at the usage limit')
  for (const denied of [first, second]) {
    expect(why(denied)).toContain('token-diet has written this session')
    expect(why(denied)).toMatch(/resume handoffs\/2026-11-21-billing-export-[0-9a-f]{8}\.md/)
  }

  // Later calls in the same window are denied without another fork; the file stays editable.
  expect(why(await $.tool.call({ tool: 'Bash', command: 'ls' }))).toContain('token-diet has written')
  await $.tool.call({ tool: 'Edit', file_path: path, old_string: 'a', new_string: 'b' })
  expect(asked.length).toBe(1)
  expect(ran).toEqual(['Edit'])

  // The fork's tokens are in the usage log.
  await $.session.measure(measure(210_000, 97))
  const log = Object.entries(files).find(([name]) => name.endsWith('.jsonl'))?.[1] ?? ''
  expect(log).toContain('"claude-fable-5-2":[40,400,200000,0,0]')
})

test('a plain handoff file this session does not hold is left alone', async ($, on) => {
  mock.clock(on, { now: T0 })
  const files = disk(on, {}, /(^|\/)HANDOFF\.md$/)
  forks(on, HANDOFF_REPLY)
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  on('tool.call', () => ({ result: {} }))

  await $.session.measure(measure(210_000, 96))
  const denied = why(await $.tool.call({ tool: 'Bash', command: 'ls' }))
  const written = Object.keys(files).filter(name => name.endsWith('.md'))
  expect(written.length).toBe(1)
  expect(written[0]).toMatch(/HANDOFF-[0-9a-f]{8}\.md$/)
  expect(denied).toMatch(/resume HANDOFF-[0-9a-f]{8}\.md/)
})

test('a handoff this session wrote earlier is brought up to date in place', async ($, on) => {
  mock.clock(on, { now: T0 })
  const files = disk(on)
  const asked = forks(on, HANDOFF_REPLY)
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  on('tool.call', (_, e) => {
    if (e.tool === 'Write') files[e.file_path] = e.content
    return { result: {} }
  })

  await $.session.measure(measure(100_000, 50))
  await $.tool.call({ tool: 'Write', file_path: '/repo/HANDOFF.md', content: '# Handoff: old notes' })
  await $.tool.call({ tool: 'Bash', command: 'npm   test\n-- export' })
  await $.session.measure(measure(210_000, 96))
  expect(why(await $.tool.call({ tool: 'Bash', command: 'git push' }))).toContain('resume /repo/HANDOFF.md')
  expect(asked[0]?.prompt).toContain('# Handoff: old notes')
  // The fork is told the steps it cannot see yet, and which one never ran.
  expect(asked[0]?.prompt).toContain('- Write: /repo/HANDOFF.md\n- Bash: npm test -- export\n- Bash: git push (blocked by the usage limit)')
  expect(files['/repo/HANDOFF.md']).toContain('# Handoff: billing export')
})

test('a current handoff, a reply that is no handoff, or autoHandoff off: Claude is asked as before', async ($, on) => {
  mock.clock(on, { now: T0 })
  const files = disk(on)
  const asked = forks(on, 'Sorry, here is a summary instead: all good.')
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  on('tool.call', () => ({ result: {} }))

  // No handoff in the reply: nothing is written and the old instruction stands.
  await $.session.measure(measure(210_000, 96))
  expect(why(await $.tool.call({ tool: 'Bash', command: 'ls' }))).toContain('If the handoff is not written yet, write it')
  expect(asked.length).toBe(1)
  expect(Object.keys(files).filter(name => name.endsWith('.md'))).toEqual([])

  // The next 5-hour window: Claude wrote the handoff 10k tokens ago, so no fork is made.
  const next = { ...measure(215_000, 50), rateLimits: [{ kind: 'five_hour', percentUsed: 50, resetsAt: '2026-11-21T21:40:00Z' }] }
  await $.session.measure(next)
  await $.tool.call({ tool: 'Write', file_path: '/repo/HANDOFF.md', content: 'x' })
  await $.session.measure({ ...next, context: { ...next.context, tokens: 225_000 }, rateLimits: [{ kind: 'five_hour', percentUsed: 96, resetsAt: '2026-11-21T21:40:00Z' }] })
  expect(why(await $.tool.call({ tool: 'Bash', command: 'ls' }))).toContain('Only the handoff file (/repo/HANDOFF.md)')
  expect(asked.length).toBe(1)
})

test('autoHandoff off makes no fork', { options: { autoHandoff: false } }, async ($, on) => {
  mock.clock(on, { now: T0 })
  disk(on)
  const asked = forks(on, HANDOFF_REPLY)
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  on('tool.call', () => ({ result: {} }))

  await $.session.measure(measure(210_000, 96))
  expect(why(await $.tool.call({ tool: 'Bash', command: 'ls' }))).toContain('If the handoff is not written yet, write it')
  expect(asked.length).toBe(0)
})

const skill = (text: string, extra: object = {}) => ({ skill: 'big-skill', text, frontmatter: {}, source: 'plugin' as const, pluginName: 'other', ...extra })

test('skill text is cut at 30000 chars by default, and only when its file can be read back', async ($, on) => {
  on('skill.prompt', (_, e) => ({ text: e.text }))
  const long = 'x'.repeat(50_000)
  expect((await $.skill.prompt(skill(long))).text).toBe(long)
  const cut = (await $.skill.prompt(skill(long, { path: '/s/big/SKILL.md' }))).text
  expect(cut).toContain('20000 of 50000 chars not shown')
  expect((await $.skill.prompt(skill('x'.repeat(30_000), { path: '/s/big/SKILL.md' }))).text).toBe('x'.repeat(30_000))
})

test('skillBodyMaxChars cuts a longer skill text and names the file to read', { options: { skillBodyMaxChars: 100 } }, async ($, on) => {
  on('skill.prompt', (_, e) => ({ text: e.text }))
  const cut = (await $.skill.prompt(skill('x'.repeat(250), { path: '/s/big/SKILL.md' }))).text
  expect(cut.startsWith('x'.repeat(100) + '\n')).toBe(true)
  expect(cut).not.toContain('x'.repeat(101))
  expect(cut).toContain('150 of 250 chars not shown')
  expect(cut).toContain('Read /s/big/SKILL.md for the rest')

  // A skill with no file cannot be read back: it is left whole.
  expect((await $.skill.prompt(skill('x'.repeat(250)))).text).toBe('x'.repeat(250))

  // Not longer than the cap, or token-diet's own: untouched.
  expect((await $.skill.prompt(skill('x'.repeat(100)))).text).toBe('x'.repeat(100))
  const own = await $.skill.prompt(skill('x'.repeat(250), { skill: 'token-diet:other', pluginName: 'token-diet' }))
  expect(own.text).toBe('x'.repeat(250))
})

test('the session cost and the startup size are logged, and the report splits off what the loop did not spend', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const files = disk(on)
  // A resumed session: /cost already holds $10 when this log starts, which is only the baseline.
  let usd = 10
  let advisor = false
  on('session.usage', () => ({ value: { startedAt: T0, context: { tokens: 0 }, rateLimits: [], cost: { usd } } as never }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  on('turn.step', async function* (_, e) {
    const server = advisor ? { serverToolUses: [{ id: 'a', name: 'advisor', input: {}, startedAt: T0, endedAt: T0 }] } : {}
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: stepUsage('claude-sonnet-5-5', 1_000_000, 0, 0, 0), ...server } as never
  })
  const step = async () => {
    for await (const _chunk of $.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1 })) void _chunk
  }
  await step()
  await $.session.measure(measure(24_000, 11))
  await clock.advance(MIN)
  advisor = true
  await step()
  usd = 13.5
  await $.session.measure(measure(90_000, 12))
  // After a /clear the session is smaller than it started: the last line holds the smallest.
  await clock.advance(MIN)
  await $.session.measure(measure(20_000, 13))
  const [path] = Object.keys(files)
  const rows = (files[path ?? ''] ?? '').trim().split('\n').map(l => JSON.parse(l))
  expect(rows[0].usd).toBe(10)
  expect(rows[0].start).toBe(24_000)
  expect(rows[1].adv).toBe(1)
  expect(rows[2].start).toBe(20_000)
  const report = (await $.command.run(slash('token-diet-usage'))).text ?? ''
  // $2 of Sonnet 5.5 input in the loop after the baseline, $3.50 more by /cost: $1.50 (43%) beside it.
  expect(report).toContain('/cost minus the logged loop: $1.50 of $3.50 (43%), 1 advisor call,')
  expect(report).toContain('Startup context: median 20k')
})

test('the startup size shows in the band, yellow over the target, with no toast', { options: { startupWarnTokens: 30_000 } }, async ($, on) => {
  mock.clock(on, { now: T0 })
  const toasts: string[] = []
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', (_, e) => (toasts.push(e.text), { value: undefined }))
  await $.session.measure(measure(34_000, 5))
  await $.session.measure(measure(60_000, 5))
  expect(toasts.filter(t => t.includes('Startup')).length).toBe(0)
  const band = { plugin: 'token-diet', component: 'AbovePrompt', surface: 'terminal', props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 4, bodyColumns: 100, scroll: { offset: 0, bodyRows: 20 }, view: {} } } as const
  const ui = await $.ui.mount(band)
  expect((await ui.find({ type: 'Text', text: /start 34k/ }))?.props.color).toBe('yellow')
  await ui.unmount()
})

test('with no model calls logged the report still gives the startup size', async ($, on) => {
  mock.clock(on, { now: T0 })
  disk(on, { '/cfg/token-diet/usage/2026-11-21-aaaaaaaa.jsonl': JSON.stringify({ t: T0 - MIN, ctx: 31_000, start: 31_000 }) + '\n' })
  const report = (await $.command.run(slash('token-diet-usage'))).text ?? ''
  expect(report).toContain('Startup context: median 31k')
  expect(report).toContain('No model calls logged yet')
})

test('near the hard limit another session\'s higher reading blocks tool calls', async ($, on) => {
  mock.clock(on, { now: T0 })
  const resets = '2026-11-21T16:40:00Z'
  const other = JSON.stringify({ t: T0 - MIN, five: [96, resets], wk: [10, '2026-11-25T08:00:00Z'] }) + '\n'
  disk(on, { '/cfg/token-diet/usage/2026-11-21-aaaaaaaa.jsonl': other })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  on('tool.call', () => ({ result: {} }))
  await $.session.measure(measure(50_000, 92))
  const blocked = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(blocked.isError === true || blocked.deny !== undefined).toBe(true)
})

test('several sessions over the limit name each window once, at the highest reading', { options: { autoHandoff: false } }, async ($, on) => {
  mock.clock(on, { now: T0 })
  const resets = '2026-11-21T16:40:00Z'
  const row = (five: number) => JSON.stringify({ t: T0 - MIN, five: [five, resets], wk: [10, '2026-11-25T08:00:00Z'] }) + '\n'
  disk(on, { '/cfg/token-diet/usage/2026-11-21-aaaaaaaa.jsonl': row(97), '/cfg/token-diet/usage/2026-11-21-bbbbbbbb.jsonl': row(96) })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  on('tool.call', () => ({ result: {} }))
  await $.session.measure(measure(50_000, 95))
  const text = why(await $.tool.call({ tool: 'Bash', command: 'ls' }))
  expect(text).toContain('5h 97%')
  expect(text.match(/5h /g)?.length).toBe(1)
})

test('crossSession off ignores other sessions', { options: { crossSession: false } }, async ($, on) => {
  mock.clock(on, { now: T0 })
  const other = JSON.stringify({ t: T0 - MIN, five: [96, '2026-11-21T16:40:00Z'] }) + '\n'
  disk(on, { '/cfg/token-diet/usage/2026-11-21-aaaaaaaa.jsonl': other })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', () => ({ value: undefined }))
  on('tool.call', () => ({ result: {} }))
  await $.session.measure(measure(50_000, 92))
  const ok = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(ok.deny).toBeUndefined()
})

// A /context breakdown as session.usage answers it, with only the parts slim reads filled in.
const breakdown = (over: Partial<SessionContextBreakdown> = {}): SessionContextBreakdown => ({
  categories: [
    { name: 'System prompt', tokens: 4_000, color: 'gray', isDeferred: false, kind: 'used' },
    { name: 'System tools', tokens: 12_000, color: 'gray', isDeferred: false, kind: 'used' },
    { name: 'MCP tools', tokens: 900, color: 'cyan', isDeferred: false, kind: 'used' },
    { name: 'Messages', tokens: 3_000, color: 'purple', isDeferred: false, kind: 'used' },
    { name: 'Free space', tokens: 900_000, color: 'gray', isDeferred: false, kind: 'free' },
  ],
  totalTokens: 20_000,
  maxTokens: 1_000_000,
  rawMaxTokens: 1_000_000,
  autocompactSource: 'model-default',
  percentage: 2,
  gridRows: [],
  model: 'claude-opus-5-5',
  memoryFiles: [{ path: '/home/u/.claude/CLAUDE.md', type: 'User', tokens: 1_200 }],
  mcpTools: [
    { name: 'mcp__dayglance__dayglance_ping', serverName: 'dayglance', tokens: 300, isLoaded: true },
    { name: 'mcp__dayglance__dayglance_get_today', serverName: 'dayglance', tokens: 600, isLoaded: true },
  ],
  agents: [{ agentType: 'Explore', source: 'built-in', tokens: 250 }],
  skills: {
    totalSkills: 3,
    includedSkills: 3,
    tokens: 1_150,
    skillFrontmatter: [
      { name: 'token-diet:slim', source: 'plugin', pluginName: 'token-diet', tokens: 1_000 },
      { name: 'tiny-a', source: 'user', tokens: 75 },
      { name: 'tiny-b', source: 'user', tokens: 75 },
    ],
  },
  isAutoCompactEnabled: true,
  apiUsage: null,
  systemTools: [
    { name: 'Read', tokens: 2_000 },
    { name: 'Bash', tokens: 6_000 },
    { name: 'Edit', tokens: 4_000 },
  ],
  ...over,
})

const usageWith = (bd: (detail: 'full' | 'summary') => SessionContextBreakdown) => (_: unknown, e: { breakdown?: 'full' | 'summary' }) => ({
  value: {
    startedAt: T0,
    rateLimits: [],
    context: { tokens: 20_000, window: 1_000_000, percent: 2, ...(e.breakdown === undefined ? {} : { breakdown: bd(e.breakdown) }) },
  },
})

const slimLoad = { skill: 'token-diet:slim', text: 'body', frontmatter: {}, source: 'plugin', pluginName: 'token-diet' } as const
const block = (text: string) => text.slice(text.indexOf('[token-diet] Startup data'))

test('slim gets the context breakdown and the usage report', async ($, on) => {
  mock.clock(on, { now: T0 })
  disk(on)
  on('skill.prompt', (_, e) => ({ text: e.text }))
  on('session.usage', usageWith(() => breakdown()))
  const { text } = await $.skill.prompt(slimLoad)
  expect(text.startsWith('body')).toBe(true)
  const b = block(text)
  expect(b).toContain('[token-diet] Startup data')
  expect(b).not.toContain('(estimated)')
  expect(b).toContain('dayglance (2 tools) 900')
  expect(b.indexOf('dayglance (2 tools) 900')).toBeLessThan(b.indexOf('dayglance_get_today 600'))
  expect(b.indexOf('dayglance_get_today 600')).toBeLessThan(b.indexOf('dayglance_ping 300'))
  expect(b.indexOf('Bash 6000')).toBeLessThan(b.indexOf('Edit 4000'))
  expect(b.indexOf('Edit 4000')).toBeLessThan(b.indexOf('Read 2000'))
  expect(b).toContain('2 others, 150 tokens')
  expect(b).toContain('CLAUDE.md 1200')
  expect(b).not.toContain('Free space')
  expect(b).toContain('token-diet usage log: last 7 days')
})

test('slim falls back to the estimated breakdown', async ($, on) => {
  mock.clock(on, { now: T0 })
  disk(on)
  on('skill.prompt', (_, e) => ({ text: e.text }))
  on('session.usage', usageWith(detail => {
    if (detail === 'full') throw new Error('count request failed')
    return breakdown()
  }))
  const b = block((await $.skill.prompt(slimLoad)).text)
  expect(b).toContain('(estimated)')
  expect(b).toContain('dayglance (2 tools) 900')
})

test('slim says when no breakdown could be read', async ($, on) => {
  mock.clock(on, { now: T0 })
  disk(on)
  on('skill.prompt', (_, e) => ({ text: e.text }))
  on('session.usage', usageWith(() => {
    throw new Error('no session bound')
  }))
  const b = block((await $.skill.prompt(slimLoad)).text)
  expect(b).toContain('breakdown unavailable: ask the user for /context')
  expect(b).toContain('token-diet usage log: last 7 days')
})

test('slim block stays bounded', async ($, on) => {
  mock.clock(on, { now: T0 })
  disk(on)
  on('skill.prompt', (_, e) => ({ text: e.text }))
  const many = Array.from({ length: 1_200 }, (_, i) => ({ name: `mcp__big${i % 6}__tool_number_${i}`, serverName: `big${i % 6}`, tokens: 200, isLoaded: true }))
  on('session.usage', usageWith(() => breakdown({ mcpTools: many })))
  const b = block((await $.skill.prompt(slimLoad)).text)
  expect(b.length).toBeLessThanOrEqual(SLIM_BLOCK_MAX + 200)
  expect(b.split('\n').at(-1)).toMatch(/\d+ chars cut/)
  // The cut takes the end of the breakdown, never the usage report.
  expect(b).toContain('token-diet usage log: last 7 days')
  // Only per-tool MCP lines are cut: every server's total, the skills, memory files and agents stay.
  for (let s = 0; s < 6; s++) expect(b).toContain(`big${s} (200 tools) 40000`)
  expect(b).toContain('token-diet:slim 1000')
  expect(b).toContain('CLAUDE.md 1200')
  expect(b).toContain('Explore 250')
})

test('other skills get no startup data', async ($, on) => {
  mock.clock(on, { now: T0 })
  disk(on)
  on('skill.prompt', (_, e) => ({ text: e.text }))
  on('session.usage', usageWith(() => breakdown()))
  const handoff = await $.skill.prompt({ ...slimLoad, skill: 'token-diet:handoff' })
  expect(handoff.text).toContain("This session's handoff file")
  expect(handoff.text).not.toContain('Startup data')
  const other = await $.skill.prompt({ skill: 'commit', text: 'body', frontmatter: {}, source: 'plugin', pluginName: 'other' })
  expect(other.text).toBe('body')
})

// One-click clear and resume (0.6.0): the dialog after a turn that wrote this session's handoff.
const HANDOFF = '/repo/HANDOFF.md'
const OFFER = `Handoff written to ${HANDOFF}. Clear the conversation and resume from it?`

// The engine beneath: answers the dialog with `answer()` (null = dismissed), records the clear,
// the resume command, the prompt box and the toasts.
const resumeRig = (on: Parameters<TestBody>[1], answer: () => string | null, skipLoad = false) => {
  const seen = { asked: [] as string[], loads: [] as string[], runs: [] as string[], fills: [] as string[], toasts: [] as string[], logs: [] as string[], notes: [] as string[] }
  mock.clock(on, { now: T0 })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', (_, e) => (seen.toasts.push(e.text), { value: undefined }))
  on('ui.log', (_, e) => (seen.logs.push(e.text), { value: undefined }))
  on('prompt.submit', (_, e) => (seen.notes.push(...(e.context ?? [])), { text: e.text, context: e.context }))
  on('session.state', (_, e) => ({ status: e.status }))
  on('tool.call', (_, e) => {
    if (e.tool !== 'AskUserQuestion') return { result: {} }
    const q = e.questions[0]?.question ?? ''
    seen.asked.push(q)
    const a = answer()
    if (a === null) throw new Error('dismissed')
    return { result: { questions: e.questions, answers: { [q]: a } } }
  })
  // The kit has nothing beneath session.load and refuses an { id } next() did not answer: a clear
  // can only be refused here (next rejects, or { skip }). What runs after it is startResume's test.
  on('session.load', (_, e, next) => (seen.loads.push(JSON.stringify({ id: e.id, messages: e.messages })), skipLoad ? { skip: 'on hold' } : next(e)))
  on('command.run', (_, e) => (seen.runs.push(`${e.command} ${e.args}`), {}))
  on('prompt.fill', (_, e) => (seen.fills.push(e.text), { isFilled: true }))
  return seen
}

const writeHandoff = (agentId?: string) => ({ tool: 'Write' as const, file_path: HANDOFF, content: 'x', ...(agentId === undefined ? {} : { agentId }) })

test('after a handoff write the idle session offers clear and resume', async ($, on) => {
  const seen = resumeRig(on, () => 'Clear and resume')
  await $.session.measure(measure(25_000, 10))
  await $.session.measure(measure(50_000, 10))
  await $.tool.call(writeHandoff())
  await $.session.state({ status: 'idle' })
  expect(seen.asked).toEqual([OFFER])
  expect(seen.loads).toEqual(['{"messages":[]}'])

  // The offer is taken once: the next idle asks nothing.
  await $.session.state({ status: 'idle' })
  expect(seen.asked.length).toBe(1)
})

test('continue here does nothing and re-offers only after 20k more context', async ($, on) => {
  const seen = resumeRig(on, () => 'Continue here')
  await $.session.measure(measure(25_000, 10))
  await $.session.measure(measure(50_000, 10))
  await $.tool.call(writeHandoff())
  await $.session.state({ status: 'idle' })
  expect(seen.asked.length).toBe(1)
  expect(seen.loads).toEqual([])
  expect(seen.runs).toEqual([])

  await $.session.measure(measure(60_000, 10))
  await $.tool.call(writeHandoff())
  await $.session.state({ status: 'idle' })
  expect(seen.asked.length).toBe(1)

  await $.session.measure(measure(71_000, 10))
  await $.tool.call(writeHandoff())
  await $.session.state({ status: 'idle' })
  expect(seen.asked.length).toBe(2)
})

test('a dismissed dialog counts as continue here', async ($, on) => {
  const seen = resumeRig(on, () => null)
  await $.session.measure(measure(25_000, 10))
  await $.session.measure(measure(50_000, 10))
  await $.tool.call(writeHandoff())
  await $.session.state({ status: 'idle' })
  expect(seen.asked.length).toBe(1)
  expect(seen.loads).toEqual([])
  expect(seen.logs).toEqual([])

  await $.session.measure(measure(60_000, 10))
  await $.tool.call(writeHandoff())
  await $.session.state({ status: 'idle' })
  expect(seen.asked.length).toBe(1)
})

test('a smaller context after a decline offers again', async ($, on) => {
  const seen = resumeRig(on, () => 'Continue here')
  await $.session.measure(measure(25_000, 10))
  await $.session.measure(measure(300_000, 10))
  await $.tool.call(writeHandoff())
  await $.session.state({ status: 'idle' })
  expect(seen.asked.length).toBe(1)

  // A /clear by hand: a new conversation, far below the declined size, that has done some work.
  await $.session.measure(measure(30_000, 10))
  await $.session.measure(measure(55_000, 10))
  await $.tool.call(writeHandoff())
  await $.session.state({ status: 'idle' })
  expect(seen.asked.length).toBe(2)
})

test('later work in the same turn cancels the offer', async ($, on) => {
  const seen = resumeRig(on, () => 'Continue here')
  await $.session.measure(measure(25_000, 10))
  await $.session.measure(measure(50_000, 10))
  await $.tool.call(writeHandoff())
  await $.tool.call({ tool: 'Edit', file_path: '/repo/src/a.ts', old_string: 'a', new_string: 'b' })
  await $.session.state({ status: 'idle' })
  expect(seen.asked).toEqual([])

  await $.tool.call(writeHandoff())
  await $.tool.call({ tool: 'Read', file_path: '/repo/src/a.ts' })
  await $.session.state({ status: 'idle' })
  expect(seen.asked).toEqual([OFFER])
})

test('a handoff written within 20k of the startup size gets no offer: a resumed conversation updating it', async ($, on) => {
  const seen = resumeRig(on, () => 'Clear and resume')
  await $.session.measure(measure(25_000, 10))
  await $.session.measure(measure(40_000, 10))
  await $.tool.call(writeHandoff())
  await $.session.state({ status: 'idle' })
  expect(seen.asked).toEqual([])

  await $.session.measure(measure(46_000, 10))
  await $.tool.call(writeHandoff())
  await $.session.state({ status: 'idle' })
  expect(seen.asked).toEqual([OFFER])
})

test('a tool call running beside the handoff write cancels the offer', async ($, on) => {
  const seen = resumeRig(on, () => 'Continue here')
  await $.session.measure(measure(25_000, 10))
  await $.session.measure(measure(50_000, 10))
  await Promise.all([$.tool.call(writeHandoff()), $.tool.call({ tool: 'Bash', command: 'make' })])
  await $.session.state({ status: 'idle' })
  expect(seen.asked).toEqual([])
})

test('no offer at the hard limit', async ($, on) => {
  const seen = resumeRig(on, () => 'Clear and resume')
  await $.session.measure(measure(25_000, 10))
  await $.session.measure(measure(50_000, 96))
  await $.tool.call(writeHandoff())
  await $.session.state({ status: 'idle' })
  expect(seen.asked).toEqual([])
  expect(seen.loads).toEqual([])
})

test('the dialog is not a tool call of the main loop: queued notes wait for the model', async ($, on) => {
  const seen = resumeRig(on, () => 'Continue here')
  await $.session.measure(measure(25_000, 10))
  await $.session.measure(measure(50_000, 10))
  await $.tool.call(writeHandoff())
  // A context nudge queued after the write, still waiting when the turn ends.
  await $.session.measure(measure(160_000, 10))
  await $.session.state({ status: 'idle' })
  expect(seen.asked).toEqual([OFFER])
  await $.prompt.submit(typed('next'))
  expect(seen.notes.join('\n')).toContain('160k')
})

test("no offer for a subagent's write", async ($, on) => {
  const seen = resumeRig(on, () => 'Clear and resume')
  await $.session.measure(measure(25_000, 10))
  await $.session.measure(measure(50_000, 10))
  await $.tool.call(writeHandoff('a1'))
  await $.session.state({ status: 'idle' })
  expect(seen.asked).toEqual([])
})

test('resumeOffer false turns it off', { options: { resumeOffer: false } }, async ($, on) => {
  const seen = resumeRig(on, () => 'Clear and resume')
  await $.session.measure(measure(25_000, 10))
  await $.session.measure(measure(50_000, 10))
  await $.tool.call(writeHandoff())
  await $.session.state({ status: 'idle' })
  expect(seen.asked).toEqual([])
})

for (const skipped of [false, true]) {
  test(`a refused clear runs nothing and says how to do it by hand (${skipped ? 'skip' : 'rejected'})`, async ($, on) => {
    const seen = resumeRig(on, () => 'Clear and resume', skipped)
    await $.session.measure(measure(25_000, 10))
    await $.session.measure(measure(50_000, 10))
    await $.tool.call(writeHandoff())
    await $.session.state({ status: 'idle' })
    expect(seen.loads).toEqual(['{"messages":[]}'])
    expect(seen.runs).toEqual([])
    expect(seen.fills).toEqual([])
    expect(seen.toasts.length).toBe(1)
    expect(seen.toasts[0]).toContain('/clear')
    expect(seen.toasts[0]).toContain(`/token-diet:handoff resume ${HANDOFF}`)
  })
}

// What runs after the clear, with the engine's calls passed in: the kit cannot clear a session.
const resumeIO = (runOk: (attempt: number) => boolean, filled = true) => {
  const seen = { runs: [] as string[], waits: [] as number[], fills: [] as string[], toasts: [] as string[] }
  const io = {
    run: async (args: string) => {
      seen.runs.push(args)
      if (!runOk(seen.runs.length)) throw new Error('no command named /token-diet:handoff in this session')
    },
    sleep: async (ms: number) => void seen.waits.push(ms),
    fill: async (text: string) => (seen.fills.push(text), filled),
    toast: (text: string) => void seen.toasts.push(text),
  }
  return { seen, io }
}

test('after the clear the resume runs at once when the command is there', async () => {
  const { seen, io } = resumeIO(() => true)
  await startResume(io, HANDOFF)
  expect(seen.runs).toEqual([`resume ${HANDOFF}`])
  expect(seen.waits).toEqual([])
  expect(seen.fills).toEqual([])
  expect(seen.toasts).toEqual([])
})

test('the resume is retried while the command list is rebuilt', async () => {
  const { seen, io } = resumeIO(n => n === 2)
  await startResume(io, HANDOFF)
  expect(seen.runs.length).toBe(2)
  expect(seen.waits).toEqual([300])
  expect(seen.fills).toEqual([])
})

test('if the resume command cannot run, it is put in the prompt box', async () => {
  const { seen, io } = resumeIO(() => false)
  await startResume(io, HANDOFF)
  expect(seen.runs.length).toBe(3)
  expect(seen.waits).toEqual([300, 1500])
  expect(seen.fills).toEqual([`/token-diet:handoff resume ${HANDOFF}`])
  expect(seen.toasts.length).toBe(1)
  expect(seen.toasts[0]).toContain('Enter')
})

test('if the prompt box cannot take it either, the toast gives the command', async () => {
  const { seen, io } = resumeIO(() => false, false)
  await startResume(io, HANDOFF)
  expect(seen.toasts.length).toBe(1)
  expect(seen.toasts[0]).toContain(`/token-diet:handoff resume ${HANDOFF}`)
  expect(seen.toasts[0]).not.toContain('Enter')
})

// The record: what the user said and what was put off, kept outside the handoff.
const turn = (answer: string, agentId?: string) => ({ answer, durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' as const, ...(agentId === undefined ? {} : { agentId }) })

const recordRig = (on: Parameters<TestBody>[1], files: Record<string, string> = {}, stored: Record<string, unknown> = {}) => {
  const seen = { toasts: [] as string[], sets: [] as [string, unknown][], ran: [] as string[] }
  mock.clock(on, { now: T0 })
  disk(on, files)
  const kept = new Map(Object.entries(stored))
  on('store.get', (_, e) => ({ value: kept.get(e.key) }))
  on('store.set', (_, e) => (seen.sets.push([e.key, e.value]), kept.set(e.key, e.value), { value: undefined }))
  on('session.info', () => ({ value: { transcriptPath: '/t/s.jsonl' } as never }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.toast', (_, e) => (seen.toasts.push(e.text), { value: undefined }))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('command.run', () => ({}))
  on('tool.call', (_, e) => {
    seen.ran.push(e.tool)
    if (e.tool !== 'AskUserQuestion') return { result: {} }
    return { result: { questions: e.questions, answers: { [e.questions[0]?.question ?? '']: 'B' } } }
  })
  return seen
}

const recordFiles = (files: Record<string, string>) => Object.keys(files).filter(p => p.startsWith('/cfg/token-diet/record/'))
const entries = (files: Record<string, string>) => parseRecord(files[recordFiles(files)[0] ?? ''] ?? '').entries
const record = (input: Record<string, unknown>, agentId?: string) => ({ tool: 'mcp__token-diet__record', ...input, ...(agentId === undefined ? {} : { agentId }) }) as never

test('a typed reply is recorded with the message it answered', async ($, on) => {
  const files: Record<string, string> = {}
  recordRig(on, files)

  await $.turn.complete(turn('Halt the file?'))
  await $.prompt.submit(typed('yes, in memory only'))

  expect(recordFiles(files).length).toBe(1)
  expect(entries(files)).toEqual([{ id: 'R1', t: T0, kind: 'reply', text: 'yes, in memory only', asked: 'Halt the file?' }])
  expect(files[recordFiles(files)[0] ?? '']).toContain('/t/s.jsonl')
})

test('commands, meta and subagent turns record nothing', async ($, on) => {
  const files: Record<string, string> = {}
  recordRig(on, files)

  await $.turn.complete(turn('Q?'))
  await $.turn.complete(turn('from a subagent', 'a1'))
  await $.prompt.submit({ ...typed('/clear'), command: { name: 'clear', args: '' } } as never)
  await $.prompt.submit({ ...typed('a reminder'), isMeta: true })
  await $.prompt.submit({ text: 'from a plugin', wait: false, origin: { kind: 'task-notification' } })
  expect(recordFiles(files)).toEqual([])

  await $.prompt.submit(typed('ok'))
  expect(entries(files).map(e => [e.text, e.asked])).toEqual([['ok', 'Q?']])
})

test('an AskUserQuestion choice is recorded', async ($, on) => {
  const files: Record<string, string> = {}
  recordRig(on, files)

  await $.tool.call({ tool: 'AskUserQuestion', questions: [{ question: 'Which one?', header: 'h', multiSelect: false, options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] }] })

  expect(entries(files)).toEqual([{ id: 'R1', t: T0, kind: 'answer', text: 'B', asked: 'Which one?' }])
})

test('the record tool works at the hard limit, refuses a subagent and never writes the user\'s words', async ($, on) => {
  const files: Record<string, string> = {}
  const seen = recordRig(on, files)
  await $.session.measure(measure(50_000, 96))

  const ok = await $.tool.call(record({ kind: 'deferred', text: 'db encryption until July' }))
  expect(why(ok)).toBe('')
  expect((await $.tool.call(record({ kind: 'open', text: 'x' }, 'a1'))).deny).toBeDefined()
  expect((await $.tool.call(record({ kind: 'reply', text: 'do it' }))).deny).toBeDefined()
  expect((await $.tool.call(record({ kind: 'closed', text: 'done', closes: 'R1', cites: 'R1' }))).deny).toContain('newer')
  expect(entries(files).map(e => e.kind)).toEqual(['deferred'])
  expect(seen.ran).toEqual([])
})

test('the record cannot be edited', async ($, on) => {
  const seen = recordRig(on)
  const path = '/cfg/token-diet/record/2026-11-21-0a1b2c3d.jsonl'

  expect((await $.tool.call({ tool: 'Write', file_path: path, content: 'x' })).deny).toContain('mcp__token-diet__record')
  expect((await $.tool.call({ tool: 'Edit', file_path: path, old_string: 'a', new_string: 'b' })).deny).toBeDefined()
  expect(seen.ran).toEqual([])
})

test('writing a handoff maps it to the record', async ($, on) => {
  const files: Record<string, string> = {}
  const seen = recordRig(on, files)

  await $.prompt.submit(typed('keep it in memory'))
  await $.tool.call(writeHandoff())

  const id = (recordFiles(files)[0] ?? '').replace(/^.*\/|\.jsonl$/g, '')
  expect(seen.sets).toContainEqual([`record:${HANDOFF}`, id])
})

const OLD = '/cfg/token-diet/record/2026-11-20-aaaaaaaa.jsonl'
const oldFiles = () => ({ [OLD]: `${JSON.stringify({ id: 'R1', t: 1, kind: 'reply', text: 'in memory only' })}\n` })
const oldStore = { [`record:${HANDOFF}`]: '2026-11-20-aaaaaaaa' }

test('reading a handoff on resume brings its record, once', async ($, on) => {
  const files: Record<string, string> = oldFiles()
  recordRig(on, files, oldStore)

  await $.prompt.submit(typed('carry on please'))
  await $.command.run(slash('token-diet:handoff', `resume ${HANDOFF}`))
  const first = notes(await $.tool.call({ tool: 'Read', file_path: HANDOFF }))
  expect(first).toContain('in memory only')
  expect(first).toContain('carry on please')
  expect(notes(await $.tool.call({ tool: 'Read', file_path: HANDOFF }))).toBe('')

  // This conversation now writes into that record, and what it said before the resume moved there.
  await $.prompt.submit(typed('and then this'))
  expect(parseRecord(files[OLD] ?? '').entries.map(e => e.text)).toEqual(['in memory only', 'carry on please', 'and then this'])
})

test('a write that did not resume from a handoff does not take over its record', async ($, on) => {
  const files: Record<string, string> = oldFiles()
  const seen = recordRig(on, files, oldStore)

  await $.prompt.submit(typed('a different piece of work'))
  await $.tool.call({ tool: 'Read', file_path: HANDOFF })
  await $.tool.call(writeHandoff())
  await $.prompt.submit(typed('and its second reply'))

  expect(parseRecord(files[OLD] ?? '').entries.map(e => e.text)).toEqual(['in memory only'])
  const own = recordFiles(files).find(p => p !== OLD) ?? ''
  expect(parseRecord(files[own] ?? '').entries.map(e => e.text)).toEqual(['a different piece of work', 'and its second reply'])
  expect(seen.sets).toEqual([[`record:${HANDOFF}`, own.replace(/^.*\/|\.jsonl$/g, '')]])
})

test('the Skill tool resumes too, and reading a handoff otherwise brings nothing', async ($, on) => {
  recordRig(on, oldFiles(), oldStore)

  expect(notes(await $.tool.call({ tool: 'Read', file_path: HANDOFF }))).toBe('')
  await $.tool.call({ tool: 'Skill', skill: 'token-diet:handoff', args: `resume ${HANDOFF}` })
  expect(notes(await $.tool.call({ tool: 'Read', file_path: HANDOFF }))).toContain('in memory only')

  await $.turn.complete(turn('done'))
  expect(notes(await $.tool.call({ tool: 'Read', file_path: HANDOFF }))).toBe('')
})

test('an unwritable record does not stop the session', async ($, on) => {
  const toasts: string[] = []
  mock.clock(on, { now: T0 })
  mock.store(on)
  on('env.get', () => ({ value: '/cfg' }))
  on('fs.exists', () => ({ value: false }))
  on('fs.read', () => {
    throw new Error('ENOENT')
  })
  on('fs.write', () => {
    throw new Error('EACCES')
  })
  on('ui.toast', (_, e) => (toasts.push(e.text), { value: undefined }))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))

  expect((await $.prompt.submit(typed('one'))).text).toBe('one')
  expect((await $.prompt.submit(typed('two'))).text).toBe('two')
  expect(toasts.length).toBe(1)
})

test('record false records nothing and registers no tool', { options: { record: false } }, async ($, on) => {
  const files: Record<string, string> = {}
  const tools: string[] = []
  recordRig(on, files)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: undefined as never }))
  on('tool.register', (_, e) => (tools.push(e.name), { value: { tool: e.name } as never }))

  await $.session.start({ cwd: '/repo' } as never)
  await $.prompt.submit(typed('hello'))

  expect(tools).toEqual([])
  expect(recordFiles(files)).toEqual([])
})

test('the record tool is in the prompt list, not behind ToolSearch', async ($, on) => {
  const specs: { isDeferred?: boolean }[] = []
  mock.clock(on, { now: T0 })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: undefined as never }))
  on('tool.register', (_, e) => (specs.push(e), { value: { tool: e.name } as never }))

  await $.session.start({ cwd: '/repo' } as never)

  expect(specs.map(spec => spec.isDeferred)).toEqual([false])
})

test('the record tool is registered at session start', async ($, on) => {
  const tools: string[] = []
  mock.clock(on, { now: T0 })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: undefined as never }))
  on('tool.register', (_, e) => (tools.push(e.name), { value: { tool: e.name } as never }))

  await $.session.start({ cwd: '/repo' } as never)

  expect(tools).toEqual(['record'])
})

// The plugin's own command.run skips its own hooks, so the one-click resume marks itself.
test('the one-click clear and resume brings the record too', async ($, on) => {
  resumeRig(on, () => 'Clear and resume')
  disk(on, oldFiles())
  on('store.get', (_, e) => ({ value: e.key === `record:${HANDOFF}` ? '2026-11-20-aaaaaaaa' : undefined }))
  on('store.set', () => ({ value: undefined }))

  await $.session.measure(measure(25_000, 10))
  await $.session.measure(measure(50_000, 10))
  await $.tool.call(writeHandoff())
  await $.session.state({ status: 'idle' })

  expect(notes(await $.tool.call({ tool: 'Read', file_path: HANDOFF }))).toContain('in memory only')
})

test('after a clear the session is marked, then resumed', async () => {
  const { seen, io } = resumeIO(() => true)
  const order: string[] = []
  const done = await clearThenResume(
    {
      ...io,
      run: async args => (order.push('run'), io.run(args)),
      clear: async () => (order.push('clear'), true),
      cleared: async () => void order.push('mark'),
    },
    HANDOFF,
  )
  expect(done).toBe(true)
  expect(order).toEqual(['clear', 'mark', 'run'])
  expect(seen.runs).toEqual([`resume ${HANDOFF}`])
})

test('a refused clear runs nothing, and a resume that never starts is reported', async () => {
  for (const clear of [async () => false, async () => Promise.reject(new Error('on hold'))]) {
    const { seen, io } = resumeIO(() => true)
    expect(await clearThenResume({ ...io, clear, cleared: async () => {} }, HANDOFF)).toBe(false)
    expect(seen.runs).toEqual([])
  }
  const { io } = resumeIO(() => false)
  expect(await clearThenResume({ ...io, clear: async () => true, cleared: async () => {} }, HANDOFF)).toBe(false)
})

// Auto mode. The engine beneath: what was submitted and cleared, and a config folder in memory.
const GOAL = 'finish the parser'
const autoRig = (on: Parameters<TestBody>[1], refuses?: RegExp) => {
  const seen = { asked: [] as string[], submits: [] as string[], loads: [] as string[], toasts: [] as string[], agents: [] as { id: string; status: string }[] }
  const clock = mock.clock(on, { now: T0 })
  const files = disk(on, {}, undefined, refuses)
  const kept = new Map<string, unknown>()
  on('store.get', (_, e) => ({ value: kept.get(e.key) }))
  on('store.set', (_, e) => (kept.set(e.key, e.value), { value: undefined }))
  on('session.info', () => ({ value: { transcriptPath: '/t/s.jsonl' } as never }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('session.state', (_, e) => ({ status: e.status }))
  on('session.load', (_, e) => (seen.loads.push(JSON.stringify(e.messages)), { skip: 'on hold' }))
  on('agent.list', () => ({ value: seen.agents as never }))
  on('ui.toast', (_, e) => (seen.toasts.push(e.text), { value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('prompt.submit', (_, e) => (seen.submits.push(e.text), { text: e.text, context: e.context }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('command.run', () => ({}))
  on('tool.call', (_, e) => {
    if (e.tool === 'AskUserQuestion') {
      seen.asked.push(e.questions[0]?.question ?? '')
      return { result: { questions: e.questions, answers: {} } }
    }
    return { result: e.tool === 'Bash' && e.command === 'serve' ? { backgroundTaskId: 'b1' } : {} }
  })
  // The prompts auto mode sent, not the ones the test typed.
  const sent = () => seen.submits.filter(t => t.startsWith('[token-diet auto]'))
  const report = () => Object.entries(files).find(([path]) => path.startsWith('/cfg/token-diet/auto/'))?.[1] ?? ''
  const tick = () => clock.advance(10_000)
  return { seen, clock, files, sent, report, tick }
}

const go = (args = GOAL) => slash('token-diet-auto', args)
const ended = (reason: 'answer' | 'aborted' | 'error' | 'refusal' = 'answer') =>
  ({ ...turn('ok'), reason, isAborted: reason === 'aborted' }) as never

test('auto mode submits continue below the threshold', async ($, on) => {
  const { sent, tick } = autoRig(on)
  await $.session.measure(measure(50_000, 10))
  await $.command.run(go())
  await tick()
  await tick()
  expect(sent().length).toBe(1)
  expect(sent()[0]).toContain(GOAL)
  expect(sent()[0]).toContain('approval')
  expect(sent()[0]).toContain('finished')

  // Nothing more until that turn ends.
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  await $.turn.complete(ended())
  await tick()
  expect(sent().length).toBe(2)
})

test('auto mode does not drive a busy session', async ($, on) => {
  const { sent, tick } = autoRig(on)
  await $.command.run(go())
  await $.session.state({ status: 'busy' })
  await tick()
  expect(sent()).toEqual([])
  await $.session.state({ status: 'idle' })
  await tick()
  expect(sent().length).toBe(1)
})

test('auto mode clears without asking, and a refused clear stops it with a report', async ($, on) => {
  const { seen, sent, report, tick } = autoRig(on)
  await $.session.measure(measure(25_000, 10))
  await $.session.measure(measure(160_000, 10))
  await $.command.run(go())
  await $.tool.call(writeHandoff())
  await $.session.state({ status: 'idle' })
  await tick()
  expect(seen.asked).toEqual([])
  expect(seen.loads).toEqual(['[]'])
  expect(report()).toContain('clear')
  await tick()
  await tick()
  expect(seen.loads.length).toBe(1)
  expect(sent()).toEqual([])
})

test('work after the handoff write asks for it again, and two asks are the most', async ($, on) => {
  const { seen, sent, report, tick } = autoRig(on)
  await $.session.measure(measure(25_000, 10))
  await $.session.measure(measure(160_000, 10))
  await $.command.run(go())
  await $.tool.call(writeHandoff())
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  await tick()
  expect(sent()[0]).toContain('HANDOFF.md')
  await $.turn.complete(ended())
  await tick()
  await $.turn.complete(ended())
  await tick()
  expect(sent().length).toBe(2)
  expect(seen.loads).toEqual([])
  expect(report()).toContain('no handoff')
})

test('past the threshold in auto mode the note says end the turn, not clear', async ($, on) => {
  autoRig(on)
  await $.session.measure(measure(25_000, 10))
  await $.command.run(go())
  await $.session.measure(measure(160_000, 10))
  const note = notes(await $.tool.call({ tool: 'Bash', command: 'ls' }))
  expect(note).toContain('end your turn')
  expect(note).not.toContain('/clear')
})

test('a question is refused and parked', async ($, on) => {
  const { seen } = autoRig(on)
  await $.command.run(go())
  const said = why(await $.tool.call({ tool: 'AskUserQuestion', questions: [{ question: 'Push it?', header: 'h', options: [], multiSelect: false }] }))
  expect(said).toContain('open')
  expect(said).toContain('approval')
  expect(seen.asked).toEqual([])
})

test('the 5-hour limit waits for the reset, then clears and resumes', async ($, on) => {
  const { seen, clock, sent, tick } = autoRig(on)
  await $.session.measure(measure(50_000, 96))
  await $.command.run(go())
  await $.tool.call(writeHandoff())
  await tick()
  await clock.set(Date.parse('2026-11-21T16:40:30Z'))
  await tick()
  expect(sent()).toEqual([])
  expect(seen.loads).toEqual([])
  await clock.advance(MIN)
  expect(seen.loads).toEqual(['[]'])
})

test('the weekly limit stops it', async ($, on) => {
  const { sent, report, tick } = autoRig(on)
  await $.session.measure(measure(50_000, 10, 96))
  await $.command.run(go())
  await tick()
  expect(sent()).toEqual([])
  expect(report()).toContain('weekly')
})

test('a typed prompt, Esc, or off stops it', async ($, on) => {
  const { sent, report, tick } = autoRig(on)
  await $.command.run(go())
  await tick()
  await $.prompt.submit(typed('wait, I am here'))
  await $.turn.complete(ended())
  await tick()
  expect(sent().length).toBe(1)
  expect(report()).toContain('you typed')

  await $.command.run(go())
  await tick()
  await $.turn.complete(ended('aborted'))
  await tick()
  expect(sent().length).toBe(2)

  await $.command.run(go())
  await $.command.run(go('off'))
  await tick()
  expect(sent().length).toBe(2)
})

test('it waits for running agents and background commands', async ($, on) => {
  const { seen, sent, tick } = autoRig(on)
  seen.agents = [{ id: 'a1', status: 'waiting' }]
  await $.command.run(go())
  await tick()
  expect(sent()).toEqual([])
  seen.agents = [{ id: 'a1', status: 'completed' }]
  await $.tool.call({ tool: 'Bash', command: 'serve', run_in_background: true })
  await tick()
  expect(sent()).toEqual([])
  await $.prompt.submit({ text: '<task-notification>\n<task-id>b1</task-id>\n</task-notification>', wait: false, origin: { kind: 'task-notification' } })
  await $.turn.complete(ended())
  await tick()
  expect(sent().length).toBe(1)
})

test('an API error is retried after a minute', async ($, on) => {
  const { clock, sent, tick } = autoRig(on)
  await $.command.run(go())
  await tick()
  await $.turn.complete(ended('error'))
  await clock.advance(50_000)
  expect(sent().length).toBe(1)
  await clock.advance(20_000)
  expect(sent().length).toBe(2)
})

test('finished stops it, and the report lists what is open and deferred', async ($, on) => {
  const { sent, report, tick } = autoRig(on)
  await $.command.run(go())
  await tick()
  await $.tool.call(record({ kind: 'open', text: 'which licence?' }))
  await $.tool.call(record({ kind: 'deferred', text: 'publishing, until the owner says' }))
  await $.tool.call(record({ kind: 'finished', text: 'all else is done' }))
  await $.turn.complete(ended())
  await tick()
  await tick()
  expect(sent().length).toBe(1)
  expect(report()).toContain('nothing unblocked')
  expect(report()).toContain('which licence?')
  expect(report()).toContain('publishing, until the owner says')
  expect(report()).toContain('cycles: 1')
})

test('a record that cannot be written stops auto mode', async ($, on) => {
  const { sent, report, tick } = autoRig(on, /\/token-diet\/record\//)
  await $.command.run(go())
  await tick()
  await $.tool.call(record({ kind: 'finished', text: 'all done' }))
  await $.turn.complete(ended())
  await tick()
  expect(sent().length).toBe(1)
  expect(report()).toContain('record cannot be written')
})

test('looking around after the handoff write does not make it out of date', async ($, on) => {
  const { seen, sent, tick } = autoRig(on)
  await $.session.measure(measure(25_000, 10))
  await $.session.measure(measure(160_000, 10))
  await $.command.run(go())
  await $.tool.call(writeHandoff())
  await $.tool.call({ tool: 'ToolSearch', query: 'select:x' } as never)
  await $.tool.call({ tool: 'Grep', pattern: 'x' } as never)
  await $.tool.call({ tool: 'Glob', pattern: '*' } as never)
  await $.tool.call({ tool: 'TodoWrite', todos: [] } as never)
  await tick()
  expect(sent()).toEqual([])
  expect(seen.loads).toEqual(['[]'])
})

test('a wait of an hour leaves a report and keeps waiting', async ($, on) => {
  const { seen, clock, sent, report, tick } = autoRig(on)
  seen.agents = [{ id: 'a1', status: 'running' }]
  await $.command.run(go())
  await clock.advance(59 * MIN)
  expect(report()).toBe('')
  await clock.advance(2 * MIN)
  expect(report()).toContain('still waiting')
  await clock.advance(10 * MIN)
  expect(seen.toasts.filter(t => t.includes('waiting')).length).toBe(1)
  expect(sent()).toEqual([])
  seen.agents = []
  await tick()
  expect(sent().length).toBe(1)
})

test('the band shows auto mode and its cycle', async ($, on) => {
  autoRig(on)
  const band = { plugin: 'token-diet', component: 'AbovePrompt', surface: 'terminal', props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 4, bodyColumns: 200, scroll: { offset: 0, bodyRows: 20 }, view: {} } } as const
  await $.session.measure(measure(50_000, 10))
  await $.command.run(go())
  const view = await $.ui.mount(band)
  expect(await view.find({ type: 'Text', text: /auto · cycle 1/ })).toBeDefined()
  await $.command.run(go('off'))
  expect(await view.find({ type: 'Text', text: /auto · cycle/ })).toBeUndefined()
  await view.unmount()
})

test('auto mode refuses to start without the record', { options: { record: false } }, async ($, on) => {
  const { sent, tick } = autoRig(on)
  expect(why(await $.command.run(go()))).toContain('record')
  await tick()
  expect(sent()).toEqual([])
})
