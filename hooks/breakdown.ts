// The /context breakdown as text, for /token-diet:slim: which startup parts cost what.
import type { SessionContextBreakdown } from 'claude-code'

// The whole block slim gets (breakdown and usage report) is cut here.
export const SLIM_BLOCK_MAX = 15_000
// Entries under this many tokens are folded into one line per group.
const FOLD_UNDER = 100

type Entry = { name: string; tokens: number }

const byTokens = (a: Entry, b: Entry) => b.tokens - a.tokens

// One `name tokens` line per entry, heaviest first, the small ones folded into one line.
const lines = (entries: readonly Entry[], indent: string): string[] => {
  const sorted = [...entries].sort(byTokens)
  const shown = sorted.filter(e => e.tokens >= FOLD_UNDER)
  const small = sorted.filter(e => e.tokens < FOLD_UNDER)
  const out = shown.map(e => `${indent}${e.name} ${e.tokens}`)
  if (small.length > 0) out.push(`${indent}${small.length} others, ${small.reduce((n, e) => n + e.tokens, 0)} tokens`)
  return out
}

const section = (title: string, entries: readonly Entry[] | undefined): string[] =>
  entries === undefined || entries.length === 0 ? [] : [`${title}:`, ...lines(entries, '  ')]

export const formatBreakdown = (b: SessionContextBreakdown, isEstimated: boolean): string => {
  const out = [
    `Context breakdown for ${b.modelLabel ?? b.model}${isEstimated ? ' (estimated)' : ''}: ${b.totalTokens} of ${b.rawMaxTokens} tokens.`,
  ]
  // Free space and the compaction buffer are not loaded: left out.
  out.push(
    ...section(
      'Categories',
      b.categories.filter(c => c.kind === 'used' || c.kind === 'deferred').map(c => ({ name: c.kind === 'deferred' ? `${c.name} (deferred)` : c.name, tokens: c.tokens })),
    ),
  )
  out.push(...section('System tools', b.systemTools))
  out.push(...section('Deferred built-in tools', b.deferredBuiltinTools?.map(t => ({ name: t.isLoaded ? `${t.name} (loaded)` : t.name, tokens: t.tokens }))))

  // MCP servers, heaviest first: their totals here, each server's tools at the very end, so the
  // cap only ever cuts per-tool lines (a profile with hundreds of MCP tools keeps everything else).
  const servers = new Map<string, Entry[]>()
  for (const t of b.mcpTools) {
    const prefix = `mcp__${t.serverName}__`
    const name = t.name.startsWith(prefix) ? t.name.slice(prefix.length) : t.name
    servers.set(t.serverName, [...(servers.get(t.serverName) ?? []), { name, tokens: t.tokens }])
  }
  const totals = [...servers].map(([name, tools]) => ({ name, tools, tokens: tools.reduce((n, t) => n + t.tokens, 0) })).sort(byTokens)
  const label = (s: (typeof totals)[number]) => `${s.name} (${s.tools.length} tools) ${s.tokens}`
  if (totals.length > 0) out.push('MCP servers:', ...totals.map(s => `  ${label(s)}`))

  if (b.skills !== undefined && b.skills.skillFrontmatter.length > 0) {
    out.push(`Skills (${b.skills.includedSkills} of ${b.skills.totalSkills} included, ${b.skills.tokens} tokens):`, ...lines(b.skills.skillFrontmatter, '  '))
  }
  out.push(...section('Memory files', b.memoryFiles.map(m => ({ name: m.path, tokens: m.tokens }))))
  out.push(...section('Agents', b.agents.map(a => ({ name: a.agentType, tokens: a.tokens }))))

  if (totals.length > 0) {
    out.push('MCP tools by server:')
    for (const s of totals) out.push(`  ${label(s)}`, ...lines(s.tools, '    '))
  }
  return out.join('\n')
}

// Cuts the block at SLIM_BLOCK_MAX, ending on a whole line, with a last line saying how much went.
export const capBlock = (text: string): string => {
  if (text.length <= SLIM_BLOCK_MAX) return text
  const end = text.lastIndexOf('\n', SLIM_BLOCK_MAX)
  const kept = text.slice(0, end > 0 ? end : SLIM_BLOCK_MAX)
  return `${kept}\n[token-diet] ${text.length - kept.length} chars cut here: the block is capped at ${SLIM_BLOCK_MAX}.`
}
