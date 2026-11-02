import { hashText } from './hash'
import type { OutMessage } from './openrouter'
import type { ContextSetting, LastRequest, Message, ToolPart } from './types'

/** Characters a stored step adds to the request. `stepCounter` in normalise.ts gives one. */
export type StepChars = (part: ToolPart) => number

/** The messages a request holds for this start: from the start on, plus pinned ones before it. `sorted` is by order. */
export function windowOf(sorted: Message[], startId: string | null): Message[] {
  const start = startId === null ? 0 : Math.max(0, sorted.findIndex((m) => m.id === startId))
  return sorted.filter((m, i) => i >= start || m.pinned)
}

/** Characters of a message's active version that count towards the estimate. Media and dividers count 0. */
function messageChars(m: Message, stepChars: StepChars): number {
  if (m.role === 'divider') return 0
  const version = m.versions[m.activeVersion]
  if (!version) return 0
  let chars = 0
  for (const p of version.content) {
    if (p.type === 'text') chars += p.text.length
    if (p.type === 'tool') chars += stepChars(p)
  }
  return chars
}

function charsToTokens(chars: number, ratio: number): number {
  return Math.ceil((chars / 4) * ratio)
}

/**
 * Token estimate: active-version characters ÷ 4, with each step as it goes out, plus the system
 * text and `overheadChars` (the tools JSON), times `ratio` (the correction from the last real
 * `usage.prompt_tokens`), rounded up.
 */
export function estimateTokens(messages: Message[], system: string | null, ratio: number, overheadChars: number, stepChars: StepChars): number {
  let chars = (system?.length ?? 0) + overheadChars
  for (const m of messages) chars += messageChars(m, stepChars)
  return charsToTokens(chars, ratio)
}

const MIN = 60_000

/** How long the provider keeps a prompt cache, in ms (spec §6, research §5). */
export function ttlFor(modelId: string, anthropicCacheHour: boolean): number {
  if (modelId.startsWith('anthropic/')) return anthropicCacheHour ? 60 * MIN : 5 * MIN
  const gpt = /^openai\/gpt-(\d+)(?:\.(\d+))?/.exec(modelId)
  if (gpt) {
    const major = Number(gpt[1])
    const minor = gpt[2] === undefined ? 0 : Number(gpt[2])
    if (major > 5 || (major === 5 && minor >= 6)) return 30 * MIN
  }
  return 5 * MIN
}

/**
 * The request as the cold check sees it. Tool content becomes the call id, and a call loses its
 * arguments, so a step that shrinks at render time does not read as cold. Its id and name stay, so
 * a changed step does. reasoning_details go, because a turn in flight sends them and the same turn
 * sends none once it is finished. All of these normally cost only the tail.
 * Other messages stay as they are, so a hash stored before tools existed still matches.
 */
export function canonical(outgoing: OutMessage[]): OutMessage[] {
  return outgoing.map((m) => {
    if (m.role === 'tool') return { ...m, content: m.tool_call_id }
    if (m.role !== 'assistant' || (m.reasoning_details === undefined && !m.tool_calls)) return m
    const { reasoning_details: _dropped, ...rest } = m
    if (!rest.tool_calls) return rest
    return { ...rest, tool_calls: rest.tool_calls.map((c) => ({ ...c, function: { ...c.function, arguments: '' } })) }
  })
}

/**
 * Fingerprint of a request's messages, stored as `conversation.lastRequest`.
 *
 * JSON.stringify is a safe byte-level comparison here because `buildOutgoing` always builds
 * objects with the same shape and key order (`{ role, content }`, parts `{ type, text }` or
 * `{ type, image_url: { url } }`, and `tool_calls` and `tool` messages from one renderer), so
 * equal content always gives equal JSON.
 */
export function fingerprint(outgoing: OutMessage[]): { prefixHash: string; prefixCount: number } {
  return { prefixHash: hashText(JSON.stringify(canonical(outgoing))), prefixCount: outgoing.length }
}

/**
 * True when the provider's prompt cache is surely gone: no last request, another model, provider
 * or tools JSON, the TTL ran out, or the old request is no longer an exact prefix of the new one
 * (an edit, delete, trim, or system prompt change).
 *
 * `provider` on both sides is the user's provider preference (null until Plan 4), never the
 * provider that served the reply.
 *
 * A Continue that adds its line (see `CONTINUE_TURN`) records only the history before the reply,
 * because the next request repeats no more than that. So that request reads warm. The exception
 * is a text reply that merges with an assistant reply before it: the merged message is new, so that
 * request reads cold, as it did before the line.
 */
export function isCold(
  last: LastRequest | null,
  next: { model: string; provider: string | null; toolsHash: string | null; outgoing: OutMessage[]; now: number; ttlMs: number },
): boolean {
  if (!last) return true
  if (last.model !== next.model || last.provider !== next.provider) return true
  if ((last.toolsHash ?? null) !== next.toolsHash) return true
  if (next.now - last.at > next.ttlMs) return true
  if (next.outgoing.length < last.prefixCount) return true
  return fingerprint(next.outgoing.slice(0, last.prefixCount)).prefixHash !== last.prefixHash
}

/**
 * True when `next` lets more in than `prev`: same mode, higher limit. Then the stored window start
 * should be cleared, or messages trimmed under the old limit stay out for good (the start only
 * moves forward). Lowering, a trim-to change, or a mode switch (the limits do not compare) is not a raise.
 */
export function raisesLimit(prev: ContextSetting, next: ContextSetting): boolean {
  return prev.mode === next.mode && next.limit > prev.limit
}

export interface PlanInput {
  messages: Message[]
  windowStartId: string | null
  windowStartOrder: number | null
  setting: ContextSetting
  system: string | null
  ratio: number
  cold: boolean
  /** Share of the limit above which a cold cache triggers a trim (default 0.85). */
  soft: number
  /** Characters sent with every request outside the messages: the tools JSON. */
  overheadChars: number
  stepChars: StepChars
}

export interface Plan {
  /** null = the window starts at the beginning (nothing stored, nothing trimmed). */
  startId: string | null
  startOrder: number | null
  /** True only when this plan moved the start forward to shrink the window. */
  trimmed: boolean
  /** Window + pinned-before-window, in estimated tokens (system included) or messages. */
  size: number
  limit: number
}

const fin = (x: number, fallback: number): number => (Number.isFinite(x) ? x : fallback)
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x))

/**
 * Bad stored settings (a hand-edited or corrupt row) must not stop trimming or trim everything:
 * non-finite values take the defaults (32000 / 0.7 / 0.85 / ratio 1), then limit ≥ 1,
 * trimTo in [0.1, 0.95], soft in [trimTo, 1], ratio > 0.
 */
function sane(input: PlanInput): { setting: ContextSetting; limit: number; trimTo: number; soft: number; ratio: number } {
  const limit = Math.max(1, fin(input.setting.limit, 32000))
  const trimTo = clamp(fin(input.setting.trimTo, 0.7), 0.1, 0.95)
  const soft = clamp(fin(input.soft, 0.85), trimTo, 1)
  const r = fin(input.ratio, 1)
  const ratio = r > 0 ? r : 1
  return { setting: { ...input.setting, limit, trimTo }, limit, trimTo, soft, ratio }
}

/**
 * Decide where the sent window starts. Agrees with `buildOutgoing`: it sends every message from
 * the start on, plus pinned messages before it, and drops dividers.
 *
 * Rules: the start lands on a non-divider; it never passes the last user message; trims (hard:
 * size > limit; cold: cold and size > soft × limit) move it forward one message at a time until
 * size ≤ trimTo × limit. Pinned messages always count and never leave.
 */
export function planWindow(input: PlanInput): Plan {
  const { setting, limit, trimTo, soft, ratio } = sane(input)
  const sorted = [...input.messages].sort((a, b) => a.order - b.order)
  const n = sorted.length

  let lastUser = -1
  let lastReal = -1
  for (let i = 0; i < n; i++) {
    if (sorted[i].role === 'user') lastUser = i
    if (sorted[i].role !== 'divider') lastReal = i
  }

  // Resolve the stored start: id first, then the order as fallback (the id's message was deleted).
  const stored = input.windowStartId !== null || input.windowStartOrder !== null
  let idx = 0
  if (input.windowStartId !== null && sorted.some((m) => m.id === input.windowStartId)) {
    idx = sorted.findIndex((m) => m.id === input.windowStartId)
  } else if (input.windowStartOrder !== null) {
    const order = input.windowStartOrder
    idx = sorted.findIndex((m) => m.order >= order)
    if (idx < 0) idx = n
  }
  while (idx < n && sorted[idx].role === 'divider') idx++
  // The newest turn is always sent: never start after the last user message.
  const ceiling = lastUser >= 0 ? lastUser : lastReal
  if (ceiling >= 0 && idx > ceiling) idx = ceiling

  // Size as a running sum over window + pinned-before-window.
  const weight = (m: Message): number =>
    m.role === 'divider' ? 0 : setting.mode === 'tokens' ? messageChars(m, input.stepChars) : 1
  let sum = setting.mode === 'tokens' ? (input.system?.length ?? 0) + input.overheadChars : 0
  for (let i = 0; i < n; i++) if (i >= idx || sorted[i].pinned) sum += weight(sorted[i])
  const sizeOf = (s: number): number => (setting.mode === 'tokens' ? charsToTokens(s, ratio) : s)

  let size = sizeOf(sum)
  let trimmed = false
  const mustTrim = size > limit || (input.cold && size > soft * limit)
  if (mustTrim && lastUser >= 0) {
    const target = trimTo * limit
    while (size > target && idx < lastUser) {
      // Leave sorted[idx]: it stops counting unless pinned. Then land on the next non-divider.
      if (!sorted[idx].pinned) sum -= weight(sorted[idx])
      idx++
      while (idx < lastUser && sorted[idx].role === 'divider') idx++
      size = sizeOf(sum)
      trimmed = true
    }
  }

  if (n === 0 || idx >= n || (!stored && !trimmed)) {
    return { startId: null, startOrder: null, trimmed, size, limit }
  }
  return { startId: sorted[idx].id, startOrder: sorted[idx].order, trimmed, size, limit }
}

/**
 * The window as it is stored, for display (header size, transcript marker). Resolves the stored
 * start exactly as `planWindow` does (deleted start → next by order, dividers skipped, never past
 * the last user message) but never trims: only a send moves the start.
 */
export function viewWindow(input: Omit<PlanInput, 'cold' | 'soft'>): Plan {
  const limit = Math.max(1, fin(input.setting.limit, 32000))
  const plan = planWindow({
    ...input,
    setting: { ...input.setting, limit: Number.MAX_SAFE_INTEGER },
    cold: false,
    soft: 1,
  })
  return { ...plan, limit }
}

/**
 * Where the start lands at the next trim, as far as that can be told now, or null if nothing would
 * leave. A trim at the limit takes `1 - trimTo` of the limit off the oldest messages, however much
 * comes before it. A window already past the limit goes down to `trimTo` of it. This plans the same
 * walk, with a limit that gives that target, so pinned messages, dividers and the last user message
 * follow the same rules as a real trim.
 */
export function nextTrimOrder(input: Omit<PlanInput, 'cold' | 'soft'>): number | null {
  const view = viewWindow(input)
  const { trimTo } = sane({ ...input, cold: false, soft: 1 })
  const target = Math.max(1, Math.round(Math.min(view.size - (1 - trimTo) * view.limit, trimTo * view.limit)))
  const plan = planWindow({ ...input, setting: { ...input.setting, limit: target * 2, trimTo: 0.5 }, cold: true, soft: 0.5 })
  return plan.trimmed ? plan.startOrder : null
}
