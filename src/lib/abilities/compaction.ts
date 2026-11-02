import { fallbackModelInfo, getCatalog, type ModelInfo } from '../catalog'
import { redoDue } from '../compact/ability'
import {
  askedChars,
  chunkSpans,
  lengthLine,
  mergedFlags,
  nextRollup,
  passParts,
  redoSummaries,
  spanHash,
  staleSummaries,
  summaryModelOf,
} from '../compact/plan'
import { summaries } from '../compact/store'
import { CHAPTER_PROMPT, STACK_PROMPT, SUMMARY_PROMPT } from '../compact/template'
import { nextTrimOrder, viewWindow } from '../context'
import { hashText } from '../hash'
import { safeCut } from '../notes/rules'
import { completeOnce } from '../smallModel'
import { addUsage, newId, storage } from '../storage'
import { windowInput } from '../system'
import type { ContextSetting, Conversation, Message, Summary } from '../types'
import { wantsBlock } from './registry'

export { compactionAbility } from '../compact/ability'

/** A reply that ends over this share of the limit starts on what the next trim would drop. */
export const PREPARE_AT = 0.6
/**
 * Passes in one run after a reply. At the default window a trim drops about 2.4 chunks, so 3 keeps
 * up, with a redo or a rollup in the same run at worst one reply late. Measured on the default
 * model, a chunk costs $0.001 to $0.002, and a chapter of 128,000 characters would cost about $0.015,
 * so one run stays under 2 cents. "Summarise earlier messages" has no limit: Mikael asks for that
 * one, and he can stop it.
 */
export const PASSES_PER_RUN = 3
/** A reply over this many times its ask is clipped, so one summary can't fill the block. */
const CLIP = 1.5
/**
 * Characters to a token, low on purpose, so the context check and `max_tokens` err on the safe side.
 * Live Finnish and English story text came to 3.3 to 4.5. The app's own count of 4 is for the window.
 */
const CHARS_PER_TOKEN = 2.5
/** Room for a model's own thinking. It counts in `max_tokens`. */
const THINKING_TOKENS = 1000
/** The same for a model that must think. Too little gives an empty reply, billed at each try. */
const MUST_THINK_TOKENS = 8000
/** Tokens for the prompt and the headings. */
const PROMPT_TOKENS = 1000
/** A chapter's source at most: 8 chunks. */
const CHAPTER_CHARS = 128000

/** One summary to write. `rows` are what it replaces: none for a new chunk, itself for a redo. */
interface Pass {
  level: number
  fromOrder: number
  toOrder: number
  rows: Summary[]
  fromOriginals: boolean
}

interface Run {
  id: string
  key: string
  model: string
  info: ModelInfo | undefined
  limitTokens: number | null
  signal: AbortSignal
}

export interface SummaryState {
  running: boolean
  /** "Summarise earlier messages": chunks done of the chunks it found. */
  done: number
  total: number
  /** Why the last run stopped, in words for the chat settings row. */
  problem: string | null
}

const IDLE: SummaryState = { running: false, done: 0, total: 0, problem: null }
const states = new Map<string, SummaryState>()
const listeners = new Set<() => void>()
const runs = new Map<string, { controller: AbortController; done: Promise<void> }>()

/** The same object until it changes. */
export const summaryState = (conversationId: string): SummaryState => states.get(conversationId) ?? IDLE

export function onSummaryState(fn: () => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

function setState(conversationId: string, patch: Partial<SummaryState>): void {
  states.set(conversationId, { ...summaryState(conversationId), ...patch })
  for (const fn of listeners) fn()
}

const listed = (id: string): ModelInfo | undefined => getCatalog().models.find((m) => m.id === id)

const tokensFor = (chars: number): number => Math.ceil(chars / CHARS_PER_TOKEN)

/** Room for a reply a bit over the clip, so the clip decides the length and not a cut in mid-word. */
const replyTokens = (asked: number, info: ModelInfo | undefined): number =>
  tokensFor(asked * (CLIP + 0.5)) + (info?.mandatoryReasoning ? MUST_THINK_TOKENS : THINKING_TOKENS)

/** Whether the model's context holds a pass over this text. Not in the catalog: nothing is known, so try. */
const holds = (info: ModelInfo | undefined, chars: number, reply: number): boolean =>
  !info || info.contextLength <= 0 || tokensFor(chars) + PROMPT_TOKENS + reply <= info.contextLength

const contextWords = (n: number): string => (n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}k`)

const tooSmall = (info: ModelInfo): string => `This model holds ${contextWords(info.contextLength)}. Long summaries need more, so they wait. Pick a larger one.`

/** What the chat settings row says about a model before any run, or null. */
export function summaryProblem(info: ModelInfo | undefined): string | null {
  if (!info) return null
  if (!holds(info, CHAPTER_CHARS, replyTokens(askedChars(CHAPTER_CHARS, null), info))) return tooSmall(info)
  return info.mandatoryReasoning ? 'This model always thinks first, so summaries cost more.' : null
}

/** A last line that is a heading. Models write them as `### Name` or as `- Name:`. */
const HEADING_AT_END = /\n+(?:#+[^\n]*|[-*\s]*[^\n]*:)$/

/** Cut to `limit` at a line end if one is near, or else at a word. A heading left with nothing under it goes too. */
function cutTo(text: string, limit: number): string {
  if (text.length <= limit) return text
  const line = text.lastIndexOf('\n', limit)
  if (line > limit / 2) return text.slice(0, line).trimEnd().replace(HEADING_AT_END, '')
  const word = text.lastIndexOf(' ', limit - 1)
  return `${safeCut(text, word > limit / 2 ? word : limit - 1)}…`
}

/**
 * A reply cut to `CLIP` times its ask. Most replies pass through. The template ends on "Exact
 * phrases", so a plain cut takes the one part that can't be written again: in the live check a stack
 * lost all its quotes that way. So the cut falls on what comes before that heading.
 */
export function clipSummary(text: string, asked: number): string {
  const limit = Math.round(asked * CLIP)
  if (text.length <= limit) return text
  const at = text.search(/^[#*\s-]*Exact phrases/im)
  if (at <= 0) return cutTo(text, limit)
  const phrases = cutTo(text.slice(at).trimEnd(), limit)
  const room = limit - phrases.length - 2
  return room > 0 ? `${cutTo(text.slice(0, at).trimEnd(), room)}\n\n${phrases}` : phrases
}

/** Models often repeat the last line of the prompt. In the block it would be noise. */
const withoutLength = (text: string): string => text.replace(/\s*Length: about \d+ words\.?\s*$/i, '')

const promptFor = (level: number): string => (level === 0 ? SUMMARY_PROMPT : level === 1 ? CHAPTER_PROMPT : STACK_PROMPT)

/** A row for a new chunk, so `passParts` can read its span. */
function draft(id: string, span: { fromOrder: number; toOrder: number }): Summary {
  return { id: newId(), conversationId: id, level: 0, ...span, sourceHash: '', text: '', model: '', stale: false, editedByYou: false }
}

/** A merge takes two rows or more and a new chunk none, so one row is a rewrite of that row. */
const isRedo = (p: Pass): boolean => p.rows.length === 1

/**
 * The row a pass gives. A merge with a flagged part keeps its flag, so it must not get the hash of
 * today's text: that would clear the flag at the next run.
 */
function resultOf(p: Pass, run: Run, text: string, messages: Message[]): Summary {
  const redo = isRedo(p)
  const flags = redo ? { editedByYou: false, stale: false } : mergedFlags(p.rows)
  const sourceHash = flags.stale ? hashText(p.rows.map((r) => r.sourceHash).join()) : spanHash(messages, p.fromOrder, p.toOrder)
  return {
    id: redo ? p.rows[0].id : newId(),
    conversationId: run.id,
    level: p.level,
    fromOrder: p.fromOrder,
    toOrder: p.toOrder,
    sourceHash,
    text,
    model: run.model,
    ...flags,
  }
}

/** Writes the reply if nothing it was made from moved. The call took seconds, and Mikael can edit anything meanwhile. */
function store(p: Pass, row: Summary, hash: string, id: string): Promise<boolean> {
  return summaries.change(id, (messages, now) => {
    if (spanHash(messages, p.fromOrder, p.toOrder) !== hash) return null
    const same = p.rows.every((part) => now.find((r) => r.id === part.id)?.text === part.text)
    const others = now.filter((r) => !p.rows.some((part) => part.id === r.id))
    if (!same || others.some((r) => r.fromOrder <= p.toOrder && p.fromOrder <= r.toOrder)) return null
    return { put: [row], remove: p.rows.map((r) => r.id).filter((rowId) => rowId !== row.id) }
  })
}

/** One call to the summary model. False: stop this run, and the next reply tries again. */
async function write(p: Pass, messages: Message[], run: Run): Promise<boolean> {
  const stack = !p.fromOriginals
  const { parts, chars } = passParts(messages, p.rows.length > 0 ? p.rows : [draft(run.id, p)], p.fromOriginals)
  if (chars === 0) return false
  const asked = askedChars(chars, run.limitTokens, stack)
  const maxTokens = replyTokens(asked, run.info)
  if (run.info && !holds(run.info, chars, maxTokens)) {
    setState(run.id, { problem: tooSmall(run.info) })
    return false
  }
  const hash = spanHash(messages, p.fromOrder, p.toOrder)
  const reply = await completeOnce({
    model: run.model,
    system: promptFor(p.level),
    prompt: `${parts.join('\n\n')}\n\n${lengthLine(chars, run.limitTokens, stack)}`,
    maxTokens,
    key: run.key,
    signal: run.signal,
  })
  // The provider billed this even if the reply is no use.
  const usage = reply.usage
  if (usage) await storage.mutateConversation(run.id, (c) => ({ totals: addUsage(c.totals, usage) }))
  if (run.signal.aborted) return false
  if ('error' in reply) {
    setState(run.id, { problem: `The last summary failed: ${reply.error}` })
    return false
  }
  await store(p, resultOf(p, run, clipSummary(withoutLength(reply.text), asked), messages), hash, run.id)
  return true
}

/**
 * Brings the rows in line with the messages. A row that a wider row of the same or a higher level
 * holds goes: only a merge of an old backup makes one. A row with no messages left goes, so nothing
 * sends empty text to a model. Each other row's flag says if its messages moved: an edit that was
 * undone matches its hash again and clears the flag.
 */
async function reconcile(id: string): Promise<void> {
  if ((await summaries.list(id)).length === 0) return
  const nothing = spanHash([], 0, 0)
  await summaries.change(id, (messages, rows) => {
    const gone = (a: Summary): boolean =>
      spanHash(messages, a.fromOrder, a.toOrder) === nothing ||
      rows.some((b) => b !== a && b.fromOrder <= a.fromOrder && a.toOrder <= b.toOrder && (b.level > a.level || (b.level === a.level && b.id < a.id)))
    const kept = rows.filter((r) => !gone(r))
    const stale = new Set(staleSummaries(messages, kept))
    return {
      remove: rows.filter(gone).map((r) => r.id),
      put: kept.filter((r) => r.stale !== stale.has(r.id)).map((r) => ({ ...r, stale: stale.has(r.id) })),
    }
  })
}

/**
 * The next chunk, or null. `start` is the window start. `cut` is where the next trim lands, when the
 * window is near enough to the limit to look.
 * - Anything before the start comes first, even if short: that is a chunk that came late.
 * - Ahead of the start, only whole chunks. The last span is still growing, and a pass at each reply
 *   would give a row of tiny summaries.
 * - History from before compaction began waits for Mikael's tap. Nothing here goes below the oldest
 *   summary, or below the start if there is none. `all` is that tap: it goes newest first, so a
 *   stop leaves no gap that a later run would take for a late chunk.
 */
function nextChunk(messages: Message[], rows: Summary[], start: number | null, cut: number | null, all: boolean): { fromOrder: number; toOrder: number } | null {
  const floor = all ? -Infinity : rows.length > 0 ? Math.min(...rows.map((r) => r.fromOrder)) : (start ?? -Infinity)
  const late = (start === null ? [] : chunkSpans(messages, rows, start)).filter((s) => s.fromOrder >= floor)
  if (all) return late.at(-1) ?? null
  if (late.length > 0) return late[0]
  if (cut === null) return null
  return chunkSpans(messages, rows, cut).slice(0, -1).find((s) => s.fromOrder >= floor) ?? null
}

/** What comes next, in the order the plan needs: a redo, then a rollup, then a chunk. Null: nothing to do. */
function nextPass(messages: Message[], rows: Summary[], run: Run, redo: boolean, chunk: () => { fromOrder: number; toOrder: number } | null): Pass | null {
  const due = redo ? redoSummaries(messages, rows) : []
  const stale = rows.find((r) => due.includes(r.id))
  if (stale) return { level: stale.level, fromOrder: stale.fromOrder, toOrder: stale.toOrder, rows: [stale], fromOriginals: true }

  const newest = rows.length > 0 ? Math.max(...rows.map((r) => r.toOrder)) + 1 : 0
  const rollup = nextRollup(rows, run.limitTokens, chunkSpans(messages, rows, newest))
  if (rollup) {
    const parts = rows.filter((r) => rollup.ids.includes(r.id))
    return {
      level: rollup.level,
      fromOrder: Math.min(...parts.map((r) => r.fromOrder)),
      toOrder: Math.max(...parts.map((r) => r.toOrder)),
      rows: parts,
      fromOriginals: rollup.fromOriginals,
    }
  }
  const span = chunk()
  return span && { level: 0, ...span, rows: [], fromOriginals: true }
}

async function work(id: string, all: boolean, signal: AbortSignal, busy: () => boolean): Promise<void> {
  const c = await storage.getConversation(id)
  if (!c) return
  const settings = await storage.getSettings()
  const prompt = c.systemPromptRef ? ((await storage.getPrompt(c.systemPromptRef)) ?? null) : null
  if (!wantsBlock(c, prompt)) return
  if (settings.key === null) {
    if (all) setState(id, { problem: 'No OpenRouter key set.' })
    return
  }
  const setting = c.context ?? settings.context
  const model = summaryModelOf(c, settings)
  const run: Run = {
    id,
    key: settings.key,
    model,
    info: listed(model),
    limitTokens: setting.mode === 'tokens' ? setting.limit : null,
    signal,
  }
  await reconcile(id)

  const { start, cut } = await reach(c, await storage.listMessages(id), setting)
  if (all) setState(id, { total: chunkSpans(await storage.listMessages(id), await summaries.list(id), start ?? -Infinity).length })

  let left = all ? Infinity : PASSES_PER_RUN
  while (left > 0 && !signal.aborted && (all || !busy())) {
    const [messages, rows] = await Promise.all([storage.listMessages(id), summaries.list(id)])
    const pass = nextPass(messages, rows, run, redoDue.has(id), () => nextChunk(messages, rows, start, cut, all))
    // No redo came up, so that cold moment is done with. A later edit waits for the next one.
    if (!pass || !isRedo(pass)) redoDue.delete(id)
    if (!pass) return
    const wrote = await write(pass, messages, run)
    if (!wrote) return
    left--
    if (all && pass.level === 0 && pass.rows.length === 0) setState(id, { done: summaryState(id).done + 1 })
  }
}

/** Where the window starts now, and where the next trim lands if the window is near the limit. */
async function reach(c: Conversation, messages: Message[], setting: ContextSetting): Promise<{ start: number | null; cut: number | null }> {
  const input = await windowInput(c, messages, setting, listed(c.nextModel) ?? fallbackModelInfo(c.nextModel))
  const view = viewWindow(input)
  return { start: view.startOrder, cut: view.size > PREPARE_AT * view.limit ? nextTrimOrder(input) : null }
}

function begin(id: string, all: boolean, busy: () => boolean): Promise<void> {
  const held = runs.get(id)
  if (held) return held.done
  const controller = new AbortController()
  setState(id, { running: true, done: 0, total: 0, problem: null })
  const done = work(id, all, controller.signal, busy)
    .catch((e: unknown) => console.error('summaries failed', e))
    .finally(() => {
      runs.delete(id)
      setState(id, { running: false })
    })
  runs.set(id, { controller, done })
  return done
}

/**
 * Fire and forget, one run per chat at a time. A second call joins the run. It runs after a reply
 * ends, never inside one, and never throws. Errors stay for the next reply to retry. `busy`: a
 * reply started, so stop at the next pass, and the end of that reply goes on from there. A Stop of
 * a reply does not reach this run.
 */
export const prepareSummaries = (conversationId: string, busy: () => boolean = () => false): Promise<void> =>
  begin(conversationId, false, busy)

/** "Summarise earlier messages": everything before the window start, with no limit on passes. */
export const summariseEarlier = (conversationId: string): Promise<void> => begin(conversationId, true, () => false)

/** Stops a chat's run. A pass in flight is dropped. */
export function stopSummaries(conversationId: string): void {
  runs.get(conversationId)?.controller.abort()
}

/** Parts of the trimmed history with no summary: what "Summarise earlier messages" would read. */
export function earlierSpans(start: number | null, messages: Message[], rows: Summary[]): number {
  return start === null ? 0 : chunkSpans(messages, rows, start).length
}
