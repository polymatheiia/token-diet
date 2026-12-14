// The record's pure parts: what an entry may hold, when one may close another, and the text a
// resumed session reads. No engine calls here.

export type Kind = 'reply' | 'answer' | 'deferred' | 'open' | 'closed' | 'finished'
export type Entry = { id: string; t: number; kind: Kind; text: string; asked?: string; closes?: string; cites?: string }
export type Rec = { transcripts: string[]; entries: Entry[] }

const KINDS: readonly string[] = ['reply', 'answer', 'deferred', 'open', 'closed', 'finished']
const REPLY_CHARS = 1000
const ASKED_CHARS = 400
const LINE_CHARS = 120

const num = (id: string) => Number(id.slice(1))

const firstLine = (text: string) => {
  const line = text.split('\n')[0] ?? ''
  return line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS)}…` : line
}

export const parseRecord = (text: string): Rec => {
  const rec: Rec = { transcripts: [], entries: [] }
  for (const line of text.split('\n')) {
    try {
      const row = JSON.parse(line)
      if (typeof row?.transcript === 'string') rec.transcripts.push(row.transcript)
      else if (typeof row?.id === 'string' && KINDS.includes(row.kind) && typeof row.text === 'string') rec.entries.push(row as Entry)
    } catch {}
  }
  return rec
}

export const formatRecord = (rec: Rec) =>
  [...rec.transcripts.map(transcript => ({ transcript })), ...rec.entries].map(row => `${JSON.stringify(row)}\n`).join('')

export const addEntry = (rec: Rec, entry: Omit<Entry, 'id'>): { rec: Rec; id: string } | { error: string } => {
  if (entry.kind === 'closed') {
    const target = rec.entries.find(e => e.id === entry.closes)
    if (target === undefined || (target.kind !== 'deferred' && target.kind !== 'open')) {
      return { error: `closes must be the id of a deferred or open entry, not ${entry.closes ?? 'nothing'}` }
    }
    const cited = rec.entries.find(e => e.id === entry.cites)
    if (cited === undefined || (cited.kind !== 'reply' && cited.kind !== 'answer') || num(cited.id) <= num(target.id)) {
      return { error: `cites must be the id of a reply or answer newer than ${target.id}: only the user's own words end it` }
    }
  }
  const id = `R${rec.entries.reduce((max, e) => Math.max(max, num(e.id) || 0), 0) + 1}`
  const made: Entry = { ...entry, id }
  if (entry.kind === 'reply' || entry.kind === 'answer') made.text = entry.text.slice(0, REPLY_CHARS)
  if (entry.asked !== undefined) made.asked = entry.asked.slice(-ASKED_CHARS)
  return { rec: { transcripts: rec.transcripts, entries: [...rec.entries, made] }, id }
}

// The entries of one kind that nothing has closed.
export const unclosed = (rec: Rec, kind: Kind) => {
  const closed = new Set(rec.entries.filter(e => e.kind === 'closed').map(e => e.closes))
  return rec.entries.filter(e => e.kind === kind && !closed.has(e.id))
}

export const renderRecord = (rec: Rec, path: string, max = 12_000) => {
  const closedBy = new Map(rec.entries.filter(e => e.kind === 'closed').map(e => [e.closes ?? '', e]))
  const live = (kind: Kind) => unclosed(rec, kind).map(e => `${e.id}: ${e.text}`)
  const closed = rec.entries
    .filter(e => closedBy.has(e.id))
    .map(e => {
      const by = closedBy.get(e.id) as Entry
      return `${e.id} closed by ${by.id} (cites ${by.cites}): ${firstLine(e.text)}`
    })
  const said = rec.entries.filter(e => e.kind === 'reply' || e.kind === 'answer')
  const replies = said.map(e => `${e.id}${e.asked === undefined ? '' : ` asked: ${e.asked}\n${e.id}`} user: ${e.text}`)

  const section = (title: string, lines: string[]) => (lines.length === 0 ? [] : [`\n## ${title}`, ...lines])
  const build = () =>
    [
      `[token-diet] The record of this work (${path}). The user's own words: do not ask an answered question again, ` +
        `and do not start a deferred item unless a newer reply asks for it.`,
      ...section('Deferred: do not start', live('deferred')),
      ...section('Open: waiting for the user', live('open')),
      ...section('Closed', closed),
      ...section('Replies and answers, oldest first', replies),
      ...section('Earlier transcripts (search them for anything missing here)', rec.transcripts),
    ].join('\n')

  let out = build()
  let over = out.length - max
  // Oldest first, and only replies: what the user put off or was asked stays whole.
  for (let i = 0; i < said.length && over > 0; i++) {
    const e = said[i] as Entry
    if (e.kind !== 'reply') continue
    const short = `${e.id} user: ${firstLine(e.text)} [cut; full text in ${path}]`
    const saved = (replies[i] as string).length - short.length
    if (saved <= 0) continue
    replies[i] = short
    over -= saved
  }
  out = build()
  return out
}
