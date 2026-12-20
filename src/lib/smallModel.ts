import { streamChat } from './openrouter'
import { isNanoModel } from './providers'
import { storage, zeroUsage } from './storage'
import type { Usage } from './types'

export interface SmallRequest {
  model: string
  system: string
  prompt: string
  /** The longest reply. A prompt that asks for a short one is only a request, and the whole reply is paid for. */
  maxTokens: number
  key: string
  signal: AbortSignal
}

/** `usage` on an error: the provider billed the call, as with an empty reply. The caller still counts it. */
export type SmallReply = { text: string; usage: Usage } | { error: string; usage?: Usage }

const EMPTY = 'The model sent an empty reply.'
const REFUSED = 'The provider refused this reply.'
const BROKEN = 'The provider stopped this reply with an error.'

/**
 * One request to a small model, with no stream and no tools. Never throws: a Stop comes back as an
 * error too, so the caller checks its signal. The caller adds the usage where it belongs.
 */
export async function completeOnce(req: SmallRequest): Promise<SmallReply> {
  const messages = [
    { role: 'system' as const, content: req.system },
    { role: 'user' as const, content: req.prompt },
  ]
  let text = ''
  let reason: string | undefined
  let usage: Usage | undefined
  try {
    // Summaries, digests and tidying follow the same masking choice as replies.
    const redaction = isNanoModel(req.model) && (await storage.getSettings()).nanoRedaction
    const events = streamChat(
      { model: req.model, messages, sessionId: crypto.randomUUID(), stream: false, maxTokens: req.maxTokens, redaction },
      req.key,
      req.signal,
    )
    for await (const e of events) {
      if (e.type === 'content') text += e.text
      if (e.type === 'finish') reason = e.reason
      if (e.type === 'usage') usage = e.usage
      if (e.type === 'error') return { error: e.message }
    }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'The request failed.' }
  }
  const error = reason === 'content_filter' ? REFUSED : reason === 'error' ? BROKEN : text.trim() === '' ? EMPTY : null
  if (error === null) return { text, usage: usage ?? zeroUsage() }
  return { error, ...(usage ? { usage } : {}) }
}
