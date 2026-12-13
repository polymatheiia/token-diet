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

test('the transcript paths survive a round trip', async () => {
  const rec = add({ transcripts: ['/t/a.jsonl', '/t/b.jsonl'], entries: [] }, { t: 1, kind: 'open', text: 'x' })
  expect(parseRecord(formatRecord(rec))).toEqual(rec)
})

test('closing needs a later reply or answer', async () => {
  let rec = add(add(empty, { t: 1, kind: 'reply', text: 'early' }), { t: 2, kind: 'deferred', text: 'db encryption' })
  for (const cites of ['R1', 'R2', 'R9', undefined]) {
    expect('error' in addEntry(rec, { t: 3, kind: 'closed', text: 'done', closes: 'R2', cites })).toBe(true)
  }
  rec = add(rec, { t: 4, kind: 'reply', text: 'do encryption now' })
  expect('error' in addEntry(rec, { t: 5, kind: 'closed', text: 'lifted', closes: 'R2', cites: 'R3' })).toBe(false)
})

test('a closed item shrinks to one line naming the entry that closed it', async () => {
  let rec = add(empty, { t: 1, kind: 'deferred', text: 'db encryption\nsecond line' })
  rec = add(rec, { t: 2, kind: 'reply', text: 'do encryption now' })
  rec = add(rec, { t: 3, kind: 'closed', text: 'lifted', closes: 'R1', cites: 'R2' })
  const out = renderRecord(rec, '/cfg/r.jsonl')
  expect(out).toContain('R1 closed by R3 (cites R2): db encryption')
  expect(out).not.toContain('second line')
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
