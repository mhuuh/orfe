import { fallbackModelInfo, getCatalog, type ModelInfo } from '../catalog'
import { chunkKey, clearFailure, clearFailures, dueRollup, floorOf, isSkipped, noteFailure, redoDue, rowsKey, skippedSpans } from '../compact/ability'
import {
  askedChars,
  carriedText,
  chunkSpans,
  lengthLine,
  mergedFlags,
  passParts,
  redoSummaries,
  spanHash,
  staleSummaries,
  summaryModelOf,
  withCarried,
} from '../compact/plan'
import { summaries, type SummaryChange } from '../compact/store'
import { CHAPTER_PROMPT, STACK_PROMPT, SUMMARY_PROMPT } from '../compact/template'
import { nextTrimOrder, viewWindow } from '../context'
import { hashText } from '../hash'
import { safeCut } from '../notes/rules'
import { completeOnce } from '../smallModel'
import { isNanoModel, keyForModel } from '../providers'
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
 * model, a chunk costs $0.001 to $0.002, and a chapter of 128,000 characters would cost about $0.015.
 * So a normal run stays under 1 cent, and the worst, three stale chapters at a cold moment, costs
 * about 4.5 cents. "Summarise earlier messages" has no limit: Mikael asks for that one, and he can
 * stop it.
 */
export const PASSES_PER_RUN = 3
/** A reply over this many times its ask is clipped, so one summary can't fill the block. */
const CLIP = 1.5
/**
 * The clip never goes below this. The model writes 250 words or more on any span, so a short late
 * chunk would lose its events to a small ask. 1,500 is about 250 words, and three of these fit in a
 * quarter of the default block.
 */
const CLIP_FLOOR = 1500
/** A reply may pass its source by this much: the headings of the template. */
const CLIP_MARGIN = 300
/**
 * The longest wait for one pass. Calls took about 3 seconds in the live check, and this leaves room
 * for a full chapter on a slow model that thinks first. No stream means no sign of life until the
 * end, and a call that never ends would hold the chat's run for good.
 */
export const PASS_MS = 180_000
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

/** The chat as it is now, and what a pass needs from it. */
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
  /** Spans that failed too often. Runs go past them until the next cold moment. */
  skipped: number
}

const IDLE: SummaryState = { running: false, done: 0, total: 0, problem: null, skipped: 0 }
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
 * A reply cut to `CLIP` times its ask, or `CLIP_FLOOR` if that is more, and never much over its
 * source, which would be padding. Most replies pass through. The template ends on "Exact phrases",
 * so a plain cut takes the one part that can't be written again: in the live check a stack lost all
 * its quotes that way. So the cut falls on what comes before that heading.
 */
export function clipSummary(text: string, asked: number, sourceChars: number): string {
  const limit = Math.min(Math.max(Math.round(asked * CLIP), CLIP_FLOOR), sourceChars + CLIP_MARGIN)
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
 * today's text: that would clear the flag at the next run. A merge keeps Mikael's words after `text`.
 */
function resultOf(p: Pass, run: Run, text: string, messages: Message[]): Summary {
  const redo = isRedo(p)
  const flags = redo ? { editedByYou: false, stale: false } : mergedFlags(p.rows)
  const sourceHash = flags.stale ? hashText(p.rows.map((r) => r.sourceHash).join()) : spanHash(messages, p.fromOrder, p.toOrder)
  const carried = redo ? null : carriedText(p.rows)
  return {
    id: redo ? p.rows[0].id : newId(),
    conversationId: run.id,
    level: p.level,
    fromOrder: p.fromOrder,
    toOrder: p.toOrder,
    sourceHash,
    text: withCarried(text, carried),
    model: run.model,
    ...flags,
    ...(carried === null ? {} : { carried }),
  }
}

/** A signal that fires on `signal`, or after `PASS_MS`. Call `end` when the pass is over. */
function limited(signal: AbortSignal): { signal: AbortSignal; end(): void } {
  const controller = new AbortController()
  const stop = (): void => controller.abort()
  signal.addEventListener('abort', stop)
  const timer = setTimeout(stop, PASS_MS)
  return {
    signal: controller.signal,
    end() {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
    },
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

/** One call to the summary model. False: stop this run, and the next reply tries again, a dropped reply too, or the same pass is billed again at once. */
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
  const timed = limited(run.signal)
  const reply = await completeOnce({
    model: run.model,
    system: promptFor(p.level),
    prompt: `${parts.join('\n\n')}\n\n${lengthLine(chars, run.limitTokens, stack)}`,
    maxTokens,
    key: run.key,
    signal: timed.signal,
  })
  const tooLong = timed.signal.aborted
  timed.end()
  // The provider billed this even if the reply is no use. It goes in the chat's totals with reply cost, not in `vaultUsage`.
  const usage = reply.usage
  if (usage) await storage.mutateConversation(run.id, (c) => ({ totals: addUsage(c.totals, usage) }))
  if (run.signal.aborted) return false
  if ('error' in reply) {
    setState(run.id, { problem: `The last summary failed: ${tooLong ? 'it took too long.' : reply.error}` })
    return false
  }
  return store(p, resultOf(p, run, clipSummary(withoutLength(reply.text), asked, chars), messages), hash, run.id)
}

/**
 * Brings the rows in line with the messages. A row that a wider row of the same or a higher level
 * holds goes: only a merge of an old backup makes one. A row with no messages left goes, so nothing
 * sends empty text to a model. Each other row's flag says if its messages moved: an edit that was
 * undone matches its hash again and clears the flag.
 *
 * The first look reads and hashes the whole chat, so it stays outside any write transaction: a send
 * right after a reply must not wait for it. Only a real change opens one, and that reads afresh.
 */
async function reconcile(id: string): Promise<void> {
  const before = await summaries.list(id)
  if (before.length === 0) return
  const nothing = spanHash([], 0, 0)
  const changeFor = (messages: Message[], rows: Summary[]): SummaryChange => {
    const gone = (a: Summary): boolean =>
      spanHash(messages, a.fromOrder, a.toOrder) === nothing ||
      rows.some((b) => b !== a && b.fromOrder <= a.fromOrder && a.toOrder <= b.toOrder && (b.level > a.level || (b.level === a.level && b.id < a.id)))
    const kept = rows.filter((r) => !gone(r))
    const stale = new Set(staleSummaries(messages, kept))
    return {
      remove: rows.filter(gone).map((r) => r.id),
      put: kept.filter((r) => r.stale !== stale.has(r.id)).map((r) => ({ ...r, stale: stale.has(r.id) })),
    }
  }
  const { remove, put } = changeFor(await storage.listMessages(id), before)
  if (remove?.length || put?.length) await summaries.change(id, changeFor)
}

/** How far a run reaches. */
interface Reach {
  /** The window start. */
  start: number | null
  /** Where the next trim lands, when the window is near enough to the limit to look. */
  cut: number | null
  /** `Conversation.summaryFrom`. */
  from: number
  /** The tap: Summarise earlier messages. */
  all: boolean
}

/**
 * The next chunk, or null.
 * - Anything before the start comes first, even if short: that is a chunk that came late.
 * - Ahead of the start, only whole chunks. The last span is still growing, and a pass at each reply
 *   would give a row of tiny summaries.
 * - History from before compaction began waits for Mikael's tap. Nothing here goes below
 *   `summaryFrom`, or below the oldest summary if the tap reached further. Spans start at that
 *   floor, or the one that crosses it would count as older and stay a hole. The tap goes newest
 *   first, so a stop leaves no gap that a later run would take for a late chunk.
 * - A span that failed too often stays a hole, and the run goes on with the next.
 */
function nextChunk(id: string, messages: Message[], rows: Summary[], { start, cut, from, all }: Reach): { fromOrder: number; toOrder: number } | null {
  const floor = all ? -Infinity : Math.min(from, ...rows.map((r) => r.fromOrder))
  const reachable = messages.filter((m) => m.order >= floor)
  const usable = (s: { fromOrder: number }): boolean => !isSkipped(id, chunkKey(s))
  const late = (start === null ? [] : chunkSpans(reachable, rows, start)).filter(usable)
  if (all) return late.at(-1) ?? null
  if (late.length > 0) return late[0]
  if (cut === null) return null
  return chunkSpans(reachable, rows, cut).slice(0, -1).find(usable) ?? null
}

/** What comes next, in the order the plan needs: a redo, then a rollup, then a chunk. Null: nothing to do. */
function nextPass(messages: Message[], rows: Summary[], run: Run, redo: boolean, chunk: () => { fromOrder: number; toOrder: number } | null): Pass | null {
  const due = redo ? redoSummaries(messages, rows) : []
  const stale = rows.find((r) => due.includes(r.id) && !isSkipped(run.id, rowsKey([r])))
  if (stale) return { level: stale.level, fromOrder: stale.fromOrder, toOrder: stale.toOrder, rows: [stale], fromOriginals: true }

  const merge = dueRollup(run.id, rows, run.limitTokens, messages)
  if (merge) {
    return {
      level: merge.rollup.level,
      fromOrder: Math.min(...merge.parts.map((r) => r.fromOrder)),
      toOrder: Math.max(...merge.parts.map((r) => r.toOrder)),
      rows: merge.parts,
      fromOriginals: merge.rollup.fromOriginals,
    }
  }
  const span = chunk()
  return span && { level: 0, ...span, rows: [], fromOriginals: true }
}

/** The chat as it is now. Null: this run must stop, because the chat is gone, or compaction or Plain says so, or there is no key. */
async function runNow(id: string, signal: AbortSignal): Promise<{ c: Conversation; setting: ContextSetting; run: Run } | null> {
  const c = await storage.getConversation(id)
  if (!c) return null
  const settings = await storage.getSettings()
  const prompt = c.systemPromptRef ? ((await storage.getPrompt(c.systemPromptRef)) ?? null) : null
  if (!wantsBlock(c, prompt)) return null
  const setting = c.context ?? settings.context
  const model = summaryModelOf(c, settings)
  // A NanoGPT chat must not send its text to the default OpenRouter summary model.
  if (isNanoModel(c.nextModel) && !isNanoModel(model)) {
    setState(id, { problem: 'Choose a NanoGPT summary model for this NanoGPT chat.' })
    return null
  }
  const key = keyForModel(settings, model)
  if (!key) { setState(id, { problem: 'No key set for the summary model.' }); return null }
  return { c, setting, run: { id, key, model, info: listed(model), limitTokens: setting.mode === 'tokens' ? setting.limit : null, signal } }
}

async function work(id: string, all: boolean, signal: AbortSignal, busy: () => boolean): Promise<void> {
  const first = await runNow(id, signal)
  if (!first) {
    const settings = await storage.getSettings()
    if (all && !settings.key && !settings.nanoKey) setState(id, { problem: 'No OpenRouter key set.' })
    return
  }
  const from = await floorOf(first.c)
  await reconcile(id)

  const reach = { ...(await reachOf(first.c, await storage.listMessages(id), first.setting)), from, all }
  if (all) setState(id, { total: chunkSpans(await storage.listMessages(id), await summaries.list(id), reach.start ?? -Infinity).length })

  let left = all ? Infinity : PASSES_PER_RUN
  while (left > 0 && !signal.aborted && (all || !busy())) {
    // Each pass reads the chat again: a switch turned off means off, and a new model counts at once.
    const now = await runNow(id, signal)
    if (!now) return
    const [messages, rows] = await Promise.all([storage.listMessages(id), summaries.list(id)])
    const pass = nextPass(messages, rows, now.run, redoDue.has(id), () => nextChunk(id, messages, rows, reach))
    // No redo came up, so that cold moment is done with. A later edit waits for the next one.
    if (!pass || !isRedo(pass)) redoDue.delete(id)
    if (!pass) return
    const key = pass.rows.length > 0 ? rowsKey(pass.rows) : chunkKey(pass)
    const wrote = await write(pass, messages, now.run)
    if (signal.aborted) return
    if (!wrote) {
      noteFailure(id, key)
      return
    }
    clearFailure(id, key)
    left--
    if (all && pass.level === 0 && pass.rows.length === 0) setState(id, { done: summaryState(id).done + 1 })
  }
}

/** Where the window starts now, and where the next trim lands if the window is near the limit. */
async function reachOf(c: Conversation, messages: Message[], setting: ContextSetting): Promise<Pick<Reach, 'start' | 'cut'>> {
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
      setState(id, { running: false, skipped: skippedSpans(id) })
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

/**
 * This chat's summary model. The default needs no row of its own, so it stays the default if that
 * changes. A real change clears the chat's failure counts, so he can retry a skipped span at once.
 */
export async function chooseSummaryModel(conversationId: string, model: string): Promise<void> {
  const settings = await storage.getSettings()
  const before = await storage.getConversation(conversationId)
  await storage.mutateConversation(conversationId, () => ({ summaryModel: model === settings.summaryModel ? null : model }))
  if (!before || summaryModelOf(before, settings) === model) return
  clearFailures(conversationId)
  setState(conversationId, { skipped: 0 })
}

/** The summary model in Settings. A real change clears the counts of every chat. A chat with its own model loses only some tries. */
export async function chooseDefaultSummaryModel(model: string): Promise<void> {
  const { summaryModel } = await storage.getSettings()
  await storage.setSettings({ summaryModel: model })
  if (model === summaryModel) return
  clearFailures()
  for (const id of states.keys()) setState(id, { skipped: 0 })
}

/** Stops a chat's run. A pass in flight is dropped. */
export function stopSummaries(conversationId: string): void {
  runs.get(conversationId)?.controller.abort()
}

/** Parts of the trimmed history with no summary: what "Summarise earlier messages" would read. */
export function earlierSpans(start: number | null, messages: Message[], rows: Summary[]): number {
  return start === null ? 0 : chunkSpans(messages, rows, start).length
}
