import type { Ability, SendPlan } from '../abilities/registry'
import { storage } from '../storage'
import type { Conversation, Message, Summary } from '../types'
import { chunkSpans, nextRollup, renderBlock } from './plan'
import { summaries } from './store'

/**
 * Chats that have reached a cold moment or a trim since their last redo. A run rewrites stale
 * summaries only then, so a chain of edits costs one rewrite. This lives in memory: after a reload,
 * the next cold moment asks again.
 */
export const redoDue = new Set<string>()

/** Tries of one span before a run goes past it. A span that is refused today is refused tomorrow. */
const MAX_TRIES = 3
/** Failed tries, by chat and span. In memory: after a reload a span gets its tries again. */
const failures = new Map<string, Map<string, number>>()

export function noteFailure(conversationId: string, span: string): void {
  const spans = failures.get(conversationId) ?? new Map<string, number>()
  spans.set(span, (spans.get(span) ?? 0) + 1)
  failures.set(conversationId, spans)
}

export const clearFailure = (conversationId: string, span: string): void => void failures.get(conversationId)?.delete(span)

export const isSkipped = (conversationId: string, span: string): boolean => (failures.get(conversationId)?.get(span) ?? 0) >= MAX_TRIES

export const skippedSpans = (conversationId: string): number => [...(failures.get(conversationId)?.values() ?? [])].filter((n) => n >= MAX_TRIES).length

/** A new summary model may take what the old one refused, so each span starts over. No id: every chat. */
export function clearFailures(conversationId?: string): void {
  if (conversationId === undefined) failures.clear()
  else failures.delete(conversationId)
}

/** Each skipped span gets one more try at a cold moment, so a span that stays refused costs one pass per pause, not one per reply. */
function retrySkipped(conversationId: string): void {
  const spans = failures.get(conversationId)
  for (const [span, n] of spans ?? []) if (n >= MAX_TRIES) spans?.set(span, MAX_TRIES - 1)
}

/** The name of a new chunk's span. Its end can move while the span is open, so only its start counts. */
export const chunkKey = (s: { fromOrder: number }): string => `chunk ${s.fromOrder}`

/** The name of the span of these rows. */
export function rowsKey(rows: Summary[]): string {
  return `${Math.min(...rows.map((r) => r.fromOrder))} to ${Math.max(...rows.map((r) => r.toOrder))}`
}

/**
 * The rollup to do next, and its rows, or null. A skipped rollup is taken out of the list, and its
 * range counts as a hole, so no later merge swallows it and the ones after it can still run.
 */
export function dueRollup(conversationId: string, rows: Summary[], limitTokens: number | null, messages: Message[]): { rollup: NonNullable<ReturnType<typeof nextRollup>>; parts: Summary[] } | null {
  if (rows.length === 0) return null
  const open = chunkSpans(messages, rows, Math.max(...rows.map((r) => r.toOrder)) + 1)
  let left = rows
  for (;;) {
    const rollup = nextRollup(left, limitTokens, open)
    if (!rollup) return null
    const parts = left.filter((r) => rollup.ids.includes(r.id))
    if (!isSkipped(conversationId, rowsKey(parts))) return { rollup, parts }
    left = left.filter((r) => !rollup.ids.includes(r.id))
    open.push({ fromOrder: Math.min(...parts.map((r) => r.fromOrder)), toOrder: Math.max(...parts.map((r) => r.toOrder)) })
  }
}

/** The floor of a chat's background runs, stored the first time compaction runs there. */
export async function floorOf(c: Conversation): Promise<number> {
  if (c.summaryFrom !== null) return c.summaryFrom
  const from = c.windowStartOrder ?? 0
  await storage.mutateConversation(c.id, (now) => ({ summaryFrom: now.summaryFrom ?? from }))
  return from
}

/**
 * The block for this request. It moves only at a trim or a cold moment, where the prefix is broken
 * anyway, and only with rows that are ready. This reads and never waits on a model, so a late
 * summary simply misses this send and lands at the next such moment. A summary of messages that
 * are still in the window stays out: the model can see those.
 */
async function beforeSend(plan: SendPlan): Promise<string | null> {
  const { conversation: c, startOrder } = plan
  // Here and not only in a run: this send's own trim must not pass for history older than compaction.
  await floorOf(c)
  if (!plan.trimmed && !plan.cold) return c.summaryBlock
  redoDue.add(c.id)
  const rows = await summaries.list(c.id)
  // A rollup waits: a block written now would change again when it lands, and could be over its cap.
  const waits = dueRollup(c.id, rows, plan.setting.mode === 'tokens' ? plan.setting.limit : null, plan.messages) !== null
  // After that check, so that a skipped rollup on its retry does not hold the block back.
  if (plan.cold) retrySkipped(c.id)
  // A reroll stores nothing and must not read the stored block: that holds what came after its cut.
  if (waits && !plan.local) return c.summaryBlock
  const block = renderBlock(startOrder === null ? [] : rows.filter((r) => r.fromOrder < startOrder))
  if (!plan.local && block !== c.summaryBlock) await storage.mutateConversation(c.id, () => ({ summaryBlock: block }))
  return block
}

/**
 * Compaction is a hook on the send plan, not a tool. The work of a run is in
 * `abilities/compaction.ts`. This file stays apart because the registry imports it, and that work
 * reads the registry.
 */
export const compactionAbility: Ability = {
  id: 'compaction',
  title: 'Compaction',
  summary: 'Summarise at each trim',
  tools: [],
  run: async () => 'Error: compaction has no tools.',
  describe: () => ({ running: '', done: '', past: '' }),
  hooks: { beforeSend },
  traits: { private: true },
}
