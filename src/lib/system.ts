import { abilityInstructions, activeAbilities, toolsFor, wantsBlock, wantsIndex } from './abilities/registry'
import type { ModelInfo } from './catalog'
import type { PlanInput } from './context'
import { stepCounter } from './normalise'
import { storage } from './storage'
import type { ContextSetting, Conversation, Message, Prompt } from './types'

export const CAPABILITY_NOTE =
  'Formatting: you can use Markdown (headings, lists, tables, code, footnotes) and inline HTML with style attributes — for example a coloured span, a tinted box around a recipe card, or a different font family for a poem. Use it with restraint, only where it helps the reader.'

/**
 * Prompt text, capability note, then the extras, with a blank line between. Any may be absent.
 * The extras, in order: ability instructions, note index, summary block.
 * The index and the summary block change only at a cold moment or a trim. An undo moves the index too.
 */
export function assembleSystem(
  promptText: string | null,
  capabilityNote: boolean,
  extras: (string | null)[] = [],
): string | null {
  const parts: string[] = []
  if (promptText && promptText.trim() !== '') parts.push(promptText)
  if (capabilityNote) parts.push(CAPABILITY_NOTE)
  for (const extra of extras) if (extra && extra.trim() !== '') parts.push(extra)
  return parts.length ? parts.join('\n\n') : null
}

/**
 * The system text for this chat and model, with `index` as the note index and `block` as the summary
 * block. A chat with no tools for this model, or with notes off, gets no instructions or no index.
 * The block comes from the chat's switch alone: a model with no tools still gets it. A plain chat
 * gets its prompt and nothing else.
 */
export function systemText(c: Conversation, prompt: Prompt | null, model: ModelInfo, index: string | null, block: string | null): string | null {
  if (c.plain) return assembleSystem(prompt?.text ?? null, false)
  const enabled = activeAbilities(c, prompt, model)
  const extras = [abilityInstructions(enabled, model), wantsIndex(enabled) ? index : null, wantsBlock(c, prompt) ? block : null]
  return assembleSystem(prompt?.text ?? null, c.capabilityNote, extras)
}

/** The stored state as a send would use it, before any refresh. The header counts this too. */
export async function systemFor(
  conversation: Conversation,
  model: ModelInfo,
): Promise<{ system: string | null; prompt: Prompt | null }> {
  const ref = conversation.systemPromptRef
  const prompt = ref ? ((await storage.getPrompt(ref)) ?? null) : null
  return { system: systemText(conversation, prompt, model, conversation.notesIndex, conversation.summaryBlock), prompt }
}

/**
 * What `viewWindow` needs for the chat as stored. A send counts in the same way, so the header and a
 * summary run see the size that the next request will have.
 */
export async function windowInput(c: Conversation, messages: Message[], setting: ContextSetting, model: ModelInfo): Promise<Omit<PlanInput, 'cold' | 'soft'>> {
  const { system, prompt } = await systemFor(c, model)
  const tools = toolsFor(c, prompt, model)
  return {
    messages,
    windowStartId: c.windowStartMessageId,
    windowStartOrder: c.windowStartOrder,
    setting,
    system,
    ratio: c.tokenRatio,
    overheadChars: tools?.json.length ?? 0,
    stepChars: stepCounter({ modelId: model.id, toolsEnabled: tools !== null, plain: c.plain, stripThrough: c.stripThrough }, messages),
  }
}
