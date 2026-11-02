import type { Ability, SendPlan } from '../abilities/registry'
import { storage } from '../storage'
import type { Summary } from '../types'
import { chunkSpans, nextRollup, renderBlock } from './plan'
import { summaries } from './store'

/**
 * Chats that have reached a cold moment or a trim since their last redo. A run rewrites stale
 * summaries only then, so a chain of edits costs one rewrite. This lives in memory: after a reload,
 * the next cold moment asks again.
 */
export const redoDue = new Set<string>()

/** Whether a rollup waits. A block written now would change again when it lands, and could be over its cap. */
function unsettled(plan: SendPlan, rows: Summary[]): boolean {
  if (rows.length === 0) return false
  const newest = Math.max(...rows.map((r) => r.toOrder))
  const limit = plan.setting.mode === 'tokens' ? plan.setting.limit : null
  return nextRollup(rows, limit, chunkSpans(plan.messages, rows, newest + 1)) !== null
}

/**
 * The block for this request. It moves only at a trim or a cold moment, where the prefix is broken
 * anyway, and only with rows that are ready. This reads and never waits on a model, so a late
 * summary simply misses this send and lands at the next such moment. A summary of messages that
 * are still in the window stays out: the model can see those.
 */
async function beforeSend(plan: SendPlan): Promise<string | null> {
  const { conversation: c, startOrder } = plan
  if (!plan.trimmed && !plan.cold) return c.summaryBlock
  redoDue.add(c.id)
  const rows = await summaries.list(c.id)
  if (unsettled(plan, rows)) return c.summaryBlock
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
