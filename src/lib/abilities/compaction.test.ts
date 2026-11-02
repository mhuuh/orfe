import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { exportBackup, importBackup } from '../backup'
import { fallbackModelInfo, resetCatalog, type ModelInfo } from '../catalog'
import { summaries } from '../compact/store'
import { BLOCK_MAX_TOKENS, CARRIED_LINE, CHUNK_CHARS, spanHash } from '../compact/plan'
import { CHAPTER_PROMPT, STACK_PROMPT, SUMMARY_PROMPT } from '../compact/template'
import { searchIndex } from '../search/termIndex'
import { deleteChat, deleteMessage, editMessage, generate, restoreChat, restoreMessage, sendUserMessage, setAbility, setPlain } from '../send'
import { db, newId, storage } from '../storage'
import type { Message, Summary } from '../types'
import {
  chooseDefaultSummaryModel,
  chooseSummaryModel,
  clipSummary,
  compactionAbility,
  PASS_MS,
  PASSES_PER_RUN,
  prepareSummaries,
  PREPARE_AT,
  stopSummaries,
  summariseEarlier,
  summaryProblem,
  summaryState,
} from './compaction'
import { systemText } from '../system'
import { enabledAbilities } from './registry'

const enc = new TextEncoder()
const ev = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`

const A: ModelInfo = { ...fallbackModelInfo('a/model-a'), unlisted: false, tools: true }
const NO_TOOLS: ModelInfo = { ...fallbackModelInfo('b/model-b'), unlisted: false, tools: false }

const LIMIT = 20000

interface Body {
  model: string
  stream: boolean
  max_tokens?: number
  tools?: unknown[]
  messages: { role: string; content: string }[]
}

/** Every request, split by kind. A summary pass is the one with no stream. */
let main: Body[]
let small: Body[]
/** What the next summary pass does. */
let smallReply: (b: Body) => Promise<Response>

const summaryJson = (text: string, cost = 0.001): Response =>
  new Response(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 50, cost } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })

/** Usage that fits the request, so the chat's token ratio stays near 1. */
const promptTokens = (b: Body): number => Math.ceil(b.messages.reduce((n, m) => n + m.content.length, JSON.stringify(b.tools ?? []).length) / 4)

function replySse(b: Body): Response {
  const lines = [ev({ choices: [{ delta: { content: 'ok' } }] }), ev({ choices: [{ delta: {}, finish_reason: 'stop' }] }), ev({ choices: [], usage: { prompt_tokens: promptTokens(b), completion_tokens: 5, cost: 0.01 } }), 'data: [DONE]\n\n']
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(lines.join('')))
        c.close()
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
}

function route(): void {
  main = []
  small = []
  smallReply = async (b) => summaryJson(`Summary ${small.length} of ${b.messages[1].content.length}`)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as Body
      if (body.stream) {
        main.push(body)
        return replySse(body)
      }
      small.push(body)
      return smallReply(body)
    }),
  )
}

/** A pass that hangs until it is stopped. */
const hangs = (_b: Body, signal?: AbortSignal): Promise<Response> =>
  new Promise((_resolve, reject) => {
    const stop = () => reject(new DOMException('Aborted', 'AbortError'))
    if (signal?.aborted) stop()
    signal?.addEventListener('abort', stop)
  })

/** Holds passes until `open`. Later passes go through at once. */
function gate(text: string): () => void {
  const held: (() => void)[] = []
  smallReply = () =>
    new Promise((resolve) => {
      held.push(() => resolve(summaryJson(text)))
    })
  return () => {
    smallReply = async () => summaryJson('Later.')
    for (const release of held) release()
  }
}

let id: string
const text = (n: number, chars = 4000) => `Message ${n} `.padEnd(chars, 'x ')

async function seed(count: number, chars = 4000): Promise<Message[]> {
  const out: Message[] = []
  for (let i = 0; i < count; i++) {
    const n = (await storage.listMessages(id)).length
    out.push(await storage.appendMessage(id, n % 2 === 0 ? 'user' : 'assistant', { id: newId(), content: [{ type: 'text', text: text(n, chars) }], status: 'done', createdAt: Date.now() }))
  }
  return out
}

const send = async (model = A, words = 'go on') => {
  await sendUserMessage(id, words, { reply: true, model })
  await prepareSummaries(id)
}
const system = (i: number) => main.at(i)?.messages[0].content ?? ''
const rows = async () => (await summaries.list(id)).sort((a, b) => a.fromOrder - b.fromOrder)
const makeCold = () => storage.mutateConversation(id, (c) => ({ lastRequest: c.lastRequest && { ...c.lastRequest, at: 0 } }))
const chat = async () => (await storage.getConversation(id))!

function row(over: Partial<Summary>): Summary {
  return { id: newId(), conversationId: id, level: 0, fromOrder: 1, toOrder: 1, sourceHash: 'x', text: 'A summary.', model: 'm', stale: false, editedByYou: false, ...over }
}

/** Summaries that are true of the messages now, one per `size` messages from the first. */
async function held(count: number, size: number, over: Partial<Summary> = {}): Promise<Summary[]> {
  const messages = await storage.listMessages(id)
  const list = Array.from({ length: count }, (_, i) => {
    const [fromOrder, toOrder] = [i * size + 1, (i + 1) * size]
    return row({ fromOrder, toOrder, sourceHash: spanHash(messages, fromOrder, toOrder), ...over })
  })
  await db.summaries.bulkPut(list)
  return list
}

beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()))
  resetCatalog()
  await storage.setSettings({ key: 'sk-test' })
  id = (await storage.createConversation({ nextModel: A.id, context: { mode: 'tokens', limit: LIMIT, trimTo: 0.7 } })).id
  route()
})
afterEach(async () => {
  stopSummaries(id)
  const last = prepareSummaries(id)
  stopSummaries(id)
  await last
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('the brief', () => {
  it('the block changes at a trim and stays byte-identical otherwise', async () => {
    await seed(13)
    await send()
    expect((await rows()).length).toBeGreaterThan(0)
    expect((await chat()).summaryBlock).toBeNull()
    expect(system(-1)).not.toContain('Summaries of earlier messages')

    await send()
    expect(system(-1)).toBe(system(-2))

    await seed(8)
    await send()
    const block = (await chat()).summaryBlock
    expect((await chat()).windowStartOrder).not.toBeNull()
    expect(block).toContain('Summaries of earlier messages')
    expect(system(-1)).toContain(block)
    expect(system(-1)).not.toBe(system(-2))

    await send()
    expect(system(-1)).toBe(system(-2))
    expect((await chat()).summaryBlock).toBe(block)
  })

  it('a late summary never delays a send', async () => {
    await seed(13)
    let signalOf: AbortSignal | undefined
    const fetchFn = vi.mocked(fetch)
    const real = fetchFn.getMockImplementation()!
    fetchFn.mockImplementation(async (url, init) => {
      if (!JSON.parse((init as RequestInit).body as string).stream) {
        signalOf = (init as RequestInit).signal ?? undefined
        return hangs({} as Body, signalOf)
      }
      return real(url as string, init as RequestInit)
    })
    await sendUserMessage(id, 'one', { reply: true, model: A })
    await vi.waitFor(() => expect(signalOf).toBeDefined())
    await sendUserMessage(id, 'two', { reply: true, model: A })
    const last = (await storage.listMessages(id)).at(-1)!
    expect(last.versions[0].status).toBe('done')
    expect(main).toHaveLength(2)
    expect(await rows()).toEqual([])
  })

  it('a failed summary leaves the send untouched and retries later', async () => {
    await seed(13)
    let tries = 0
    smallReply = async () => {
      tries++
      return tries === 1 ? new Response('{}', { status: 500 }) : summaryJson('Good.')
    }
    await send()
    expect((await storage.listMessages(id)).at(-1)!.versions[0].status).toBe('done')
    expect(await rows()).toEqual([])
    expect(summaryState(id).problem).not.toBeNull()

    await send()
    expect((await rows()).map((r) => r.text)).toEqual(['Good.'])
    expect(summaryState(id).problem).toBeNull()
  })

  it('switching compaction off keeps trims as they were', async () => {
    await setAbility(id, 'compaction', false)
    await seed(13)
    await send()
    expect(small).toEqual([])
    await seed(8)
    await send()
    expect((await chat()).windowStartOrder).not.toBeNull()
    expect(small).toEqual([])
    expect(system(-1)).not.toContain('Summaries of earlier messages')
  })

  it('a stored block stays out of the request while compaction is off', async () => {
    await storage.updateConversation(id, { summaryBlock: 'Summaries of earlier messages: a stored block.' })
    await setAbility(id, 'compaction', false)
    await send()
    expect(system(-1)).not.toContain('a stored block')
  })

  it('a stale chunk is redone at the next cold moment', async () => {
    await seed(13)
    await send()
    await seed(8)
    await send()
    const [first] = await rows()
    expect(first.stale).toBe(false)
    expect(first.toOrder).toBeLessThan((await chat()).windowStartOrder!)
    const covered = (await storage.listMessages(id)).find((m) => m.order === first.fromOrder)!

    const redone = () => small.filter((b) => b.messages[1].content.includes('A new text for this message.'))
    await editMessage(covered.id, 'A new text for this message.')
    await send()
    expect(redone()).toEqual([])
    const flagged = (await rows()).find((r) => r.id === first.id)!
    expect(flagged).toMatchObject({ stale: true, text: first.text })

    await makeCold()
    smallReply = async () => summaryJson('Redone.')
    await send()
    expect((await rows()).find((r) => r.id === first.id)).toMatchObject({ stale: false, text: 'Redone.' })
    expect(redone()).toHaveLength(1)

    // It lands in the block at the next cold moment, and not before.
    expect((await chat()).summaryBlock).not.toContain('Redone.')
    await send()
    expect((await chat()).summaryBlock).not.toContain('Redone.')
    await makeCold()
    await send()
    expect((await chat()).summaryBlock).toContain('Redone.')
  })

  it('a reroll inside the window touches no summary', async () => {
    await seed(13)
    await send()
    const before = await rows()
    const passes = small.length
    const reply = (await storage.listMessages(id)).at(-1)!
    await generate(id, { kind: 'reroll', messageId: reply.id }, A)
    await prepareSummaries(id)
    expect(await rows()).toEqual(before)
    expect(small).toHaveLength(passes)
  })

  it("the summary model's usage counts in the chat totals", async () => {
    await seed(13)
    const before = (await chat()).totals.cost
    await send()
    const after = (await chat()).totals
    // One reply and the passes.
    expect(after.cost).toBeCloseTo(before + 0.01 + small.length * 0.001, 6)
    expect(after.promptTokens).toBe(promptTokens(main[0]) + small.length * 100)
  })

  it('counts usage that comes with an error', async () => {
    await seed(13)
    smallReply = async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: '' }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 0, cost: 0.002 } }), { status: 200 })
    await send()
    expect(await rows()).toEqual([])
    expect((await chat()).totals.promptTokens).toBe(promptTokens(main[0]) + 7 * small.length)
  })

  it('originals stay searchable after a summary covers them', async () => {
    const [first] = await seed(1)
    await storage.mutateMessage(first.id, (m) => ({ ...m, versions: [{ ...m.versions[0], content: [{ type: 'text', text: 'The harbour bell rang at noon.' }] }] }))
    await searchIndex.index(first.id)
    await seed(12)
    await send()
    expect((await rows())[0].fromOrder).toBe(first.order)
    const found = await searchIndex.search(id, 'harbour', 5)
    expect(found.map((r) => r.messageId)).toEqual([first.id])
  })

  it('compaction still runs on a model without tools', async () => {
    await seed(13)
    await send(NO_TOOLS)
    expect((await rows()).length).toBeGreaterThan(0)
    await seed(8)
    await send(NO_TOOLS)
    expect(main.at(-1)).not.toHaveProperty('tools')
    expect(system(-1)).toContain('Summaries of earlier messages')
  })
})

describe('the ability', () => {
  it('has no tools, and hooks come from the switches, not from the tools', async () => {
    expect(compactionAbility.tools).toEqual([])
    const c = await chat()
    expect(enabledAbilities(c, null).map((a) => a.id)).toContain('compaction')
    expect(enabledAbilities({ ...c, plain: true }, null)).toEqual([])
  })

  it('a plain chat never compacts', async () => {
    await setPlain(id, true)
    await seed(13)
    await send()
    await seed(8)
    await send()
    expect(small).toEqual([])
    expect(system(-1)).not.toContain('Summaries of earlier messages')
  })

  it('puts the block last in the system message', async () => {
    const prompt = await storage.savePrompt({ name: 'P', parentId: null, text: 'THE PROMPT' })
    const s = systemText(await chat(), prompt, A, 'NOTES INDEX', 'THE BLOCK')!
    const places = ['THE PROMPT', 'Formatting:', 'Use history_search', 'NOTES INDEX', 'THE BLOCK'].map((t) => s.indexOf(t))
    expect(places).toEqual([...places].sort((a, b) => a - b))
    expect(places[0]).toBe(0)
    expect(s.endsWith('THE BLOCK')).toBe(true)
  })

  it('a model with no tools gets the block, and no index', async () => {
    const s = systemText(await chat(), null, NO_TOOLS, 'NOTES INDEX', 'THE BLOCK')!
    expect(s).toContain('THE BLOCK')
    expect(s).not.toContain('NOTES INDEX')
  })
})

describe('the run', () => {
  it('prepares only over PREPARE_AT of the limit', async () => {
    expect(PREPARE_AT).toBe(0.6)
    await seed(8)
    await send()
    expect(small).toEqual([])
  })

  it('takes only whole chunks ahead of a trim, never a short tail', async () => {
    await seed(13)
    await send()
    for (const r of await rows()) expect(r.toOrder - r.fromOrder + 1).toBeGreaterThanOrEqual(3)
    const asked = small[0].messages[1].content
    expect(asked.length).toBeGreaterThan(CHUNK_CHARS - 4000)
  })

  it('sends a chunk with the summary prompt and asks for a length', async () => {
    await seed(13)
    await send()
    const pass = small[0]
    expect(pass.model).toBe('google/gemini-3.1-flash-lite')
    expect(pass.messages[0].content).toBe(SUMMARY_PROMPT)
    expect(pass.messages[1].content).toMatch(/Length: about \d+ words\.$/)
    expect(pass.max_tokens).toBeGreaterThan(0)
  })

  it('a chat row picks the summary model before the setting', async () => {
    await storage.updateConversation(id, { summaryModel: 'c/own-model' })
    await seed(13)
    await send()
    expect(small[0].model).toBe('c/own-model')
    expect((await rows())[0].model).toBe('c/own-model')
  })

  it('fills a chunk that is late, even if it is short', async () => {
    await seed(13)
    await send()
    await seed(8)
    await send()
    const c = await chat()
    const start = c.windowStartOrder!
    const list = await rows()
    const messages = await storage.listMessages(id)
    for (const m of messages.filter((x) => x.order < start)) {
      expect(list.some((r) => r.fromOrder <= m.order && m.order <= r.toOrder)).toBe(true)
    }
  })

  it('does not touch history trimmed before compaction began', async () => {
    const old = await seed(30)
    await storage.updateConversation(id, { windowStartMessageId: old[20].id, windowStartOrder: old[20].order })
    await send()
    expect(small).toEqual([])
  })

  it('stops at its limit of passes and goes on after the next reply', async () => {
    expect(PASSES_PER_RUN).toBe(3)
    await seed(40)
    await storage.updateConversation(id, { context: { mode: 'tokens', limit: 60000, trimTo: 0.5 } })
    await send()
    expect(small).toHaveLength(PASSES_PER_RUN)
    await send()
    expect(small.length).toBeGreaterThan(PASSES_PER_RUN)
  })

  it('has one run per chat at a time', async () => {
    await seed(13)
    const open = gate('Done.')
    const one = prepareSummaries(id)
    const two = prepareSummaries(id)
    await vi.waitFor(() => expect(small).toHaveLength(1))
    open()
    await Promise.all([one, two])
    expect(small).toHaveLength(1)
  })

  it('a stop of a reply does not stop a pass', async () => {
    await seed(13)
    const open = gate('Done.')
    const run = prepareSummaries(id)
    await vi.waitFor(() => expect(small).toHaveLength(1))
    const { stop } = await import('../send')
    stop(id)
    open()
    await run
    expect((await rows()).map((r) => r.text)).toEqual(['Done.'])
  })

  it('a reply that starts stops the run at its next pass, and the next end goes on', async () => {
    await seed(40)
    await storage.updateConversation(id, { context: { mode: 'tokens', limit: 60000, trimTo: 0.5 } })
    let busy = false
    smallReply = async () => {
      busy = true
      return summaryJson('Done.')
    }
    await prepareSummaries(id, () => busy)
    expect(small).toHaveLength(1)
  })

  it('never writes onto a chat deleted meanwhile', async () => {
    await seed(13)
    const open = gate('Late.')
    const run = prepareSummaries(id)
    await vi.waitFor(() => expect(small).toHaveLength(1))
    const undo = await deleteChat(id)
    open()
    await run
    expect(await rows()).toEqual([])
    await restoreChat(undo!)
    expect(await rows()).toEqual([])
    expect(await chat()).toBeDefined()
  })

  it('a chat delete stops a pass, and the delete takes the rows with it, for Undo', async () => {
    await seed(13)
    await send()
    const kept = await rows()
    expect(kept.length).toBeGreaterThan(0)
    await prepareSummaries(id)
    let stopped = false
    const fetchFn = vi.mocked(fetch)
    fetchFn.mockImplementation(async (_url, init) => {
      const signal = (init as RequestInit).signal!
      signal.addEventListener('abort', () => {
        stopped = true
      })
      return hangs({} as Body, signal)
    })
    await seed(12)
    fetchFn.mockClear()
    void prepareSummaries(id)
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalled())
    const undo = await deleteChat(id)
    expect(stopped).toBe(true)
    expect(await rows()).toEqual([])
    await prepareSummaries(id)
    await restoreChat(undo!)
    expect(await rows()).toEqual(kept)
  })

  it('never writes a span whose text changed while the call ran', async () => {
    await seed(13)
    const first = (await storage.listMessages(id))[0]
    const open = gate('Of the old text.')
    const run = prepareSummaries(id)
    await vi.waitFor(() => expect(small).toHaveLength(1))
    await editMessage(first.id, 'Changed while the call ran.')
    open()
    await run
    expect((await rows()).some((r) => r.text === 'Of the old text.')).toBe(false)
  })

  it('never writes a merge over a summary he edited while the call ran', async () => {
    await seed(32, 2000)
    const list = await held(8, 4)
    const open = gate('A chapter.')
    const run = prepareSummaries(id)
    await vi.waitFor(() => expect(small).toHaveLength(1))
    await summaries.edit(list[0].id, 'His words.')
    open()
    await run
    expect((await rows()).map((r) => r.text)).not.toContain('A chapter.')
    // A dropped reply ends the run, so the same pass is not billed again at once.
    expect(small).toHaveLength(1)
    await prepareSummaries(id)
    expect(small[1].messages[1].content).toContain('His words.')
  })

  it('stops cleanly when a stop lands between passes', async () => {
    await seed(13)
    smallReply = async () => {
      stopSummaries(id)
      return summaryJson('Too late.')
    }
    await prepareSummaries(id)
    expect(await rows()).toEqual([])
  })

  it('a thrown error is logged, never thrown', async () => {
    await seed(13)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const list = vi.spyOn(storage, 'getSettings').mockRejectedValueOnce(new Error('broken'))
    await expect(prepareSummaries(id)).resolves.toBeUndefined()
    expect(log).toHaveBeenCalled()
    list.mockRestore()
    log.mockRestore()
  })
})

describe('stale rows', () => {
  it('clears the flag when an edit is undone', async () => {
    await seed(13)
    await send()
    const [first] = await rows()
    const m = (await storage.listMessages(id)).find((x) => x.order === first.fromOrder)!
    await editMessage(m.id, 'Changed.')
    await prepareSummaries(id)
    expect((await rows())[0].stale).toBe(true)
    await storage.mutateMessage(m.id, (x) => ({ ...x, activeVersion: 0 }))
    await prepareSummaries(id)
    expect((await rows())[0].stale).toBe(false)
  })

  it('deletes a row whose messages are all gone, and sends no empty text', async () => {
    await seed(8, 2000)
    await held(1, 4)
    for (const m of (await storage.listMessages(id)).slice(0, 4)) await storage.deleteMessage(m.id)
    await prepareSummaries(id)
    expect(await rows()).toEqual([])
    expect(small).toEqual([])
  })

  it('a message that comes back opens its range again', async () => {
    await seed(8, 2000)
    await held(1, 4)
    const m = (await storage.listMessages(id))[0]
    const undo = await deleteMessage(m.id)
    await prepareSummaries(id)
    expect((await rows())[0].stale).toBe(true)
    await restoreMessage(undo!)
    await prepareSummaries(id)
    expect((await rows())[0].stale).toBe(false)
  })

  it('redoes a chapter with the chapter prompt', async () => {
    await seed(32, 2000)
    await held(1, 32, { level: 1 })
    await editMessage((await storage.listMessages(id))[3].id, 'New.')
    await send()
    await makeCold()
    await send()
    expect(small.at(-1)!.messages[0].content).toBe(CHAPTER_PROMPT)
    expect((await rows())[0].stale).toBe(false)
  })

  it('flags a stacked summary and does not rewrite it', async () => {
    await seed(32, 2000)
    await held(1, 32, { level: 2, text: 'Stacked.' })
    await editMessage((await storage.listMessages(id))[3].id, 'New.')
    await send()
    await makeCold()
    await send()
    expect(small).toEqual([])
    const [only] = await rows()
    expect(only.stale).toBe(true)
    expect(only.text).toBe('Stacked.')
  })

  it('opens no write transaction when nothing moved, so a send never waits on a check', async () => {
    await seed(8, 2000)
    await held(2, 4)
    const change = vi.spyOn(summaries, 'change')
    await prepareSummaries(id)
    expect(change).not.toHaveBeenCalled()
    change.mockRestore()
  })

  it('flags a summary he edited and keeps his text', async () => {
    await seed(32, 2000)
    await held(1, 32, { editedByYou: true, text: 'His words.' })
    await editMessage((await storage.listMessages(id))[3].id, 'New.')
    await send()
    await makeCold()
    await send()
    expect(small).toEqual([])
    const [only] = await rows()
    expect(only.stale).toBe(true)
    expect(only.text).toBe('His words.')
  })

  it('a chunk redoes before the rollup that needs it', async () => {
    await seed(32, 2000)
    await held(8, 4)
    await editMessage((await storage.listMessages(id))[1].id, 'New.')
    // No cold moment yet, so the stale chunk waits, and no chapter can take it.
    await prepareSummaries(id)
    expect(small).toEqual([])
    await send()
    expect(small.map((b) => b.messages[0].content)).toEqual([SUMMARY_PROMPT, CHAPTER_PROMPT])
    expect((await rows()).map((r) => r.level)).toEqual([1])
  })
})

describe('rollups', () => {
  it('turns eight chunks into a chapter from the originals', async () => {
    await seed(32, 2000)
    await held(8, 4, { text: 'Chunk summary.' })
    await prepareSummaries(id)
    expect(small).toHaveLength(1)
    expect(small[0].messages[0].content).toBe(CHAPTER_PROMPT)
    expect(small[0].messages[1].content).toContain('Message 0')
    expect(small[0].messages[1].content).not.toContain('Chunk summary.')
    const list = await rows()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ level: 1, fromOrder: 1, toOrder: 32, stale: false, editedByYou: false })
  })

  it('carries his edit into the chapter, with its flag', async () => {
    await seed(32, 2000)
    const list = await held(8, 4)
    await summaries.edit(list[2].id, 'Mira is his sister.')
    await prepareSummaries(id)
    expect(small[0].messages[1].content).toContain('Mira is his sister.')
    expect(small[0].messages[1].content).toContain('summary written by the user')
    expect((await rows())[0].editedByYou).toBe(true)
  })

  describe('his edit in a rollup', () => {
    const WORDS = 'Mira is his sister, and that stays.'

    it('stands word for word after the model text, under one line, when the reply leaves it out', async () => {
      await seed(32, 2000)
      const list = await held(8, 4)
      await summaries.edit(list[2].id, WORDS)
      smallReply = async () => summaryJson('The model says nothing of her.')
      await prepareSummaries(id)
      const [chapter] = await rows()
      expect(chapter.text).toBe(`The model says nothing of her.\n\n${CARRIED_LINE}\n\n${WORDS}`)
      expect(chapter).toMatchObject({ level: 1, editedByYou: true, carried: WORDS })
    })

    it('keeps two edits in their order', async () => {
      await seed(32, 2000)
      const list = await held(8, 4)
      await summaries.edit(list[5].id, 'Later words.')
      await summaries.edit(list[2].id, 'Earlier words.')
      await prepareSummaries(id)
      expect((await rows())[0].carried).toBe('Earlier words.\n\nLater words.')
    })

    it('a rollup of a rollup carries it on, once', async () => {
      await seed(6, 2000)
      await storage.updateConversation(id, { context: { mode: 'messages', limit: 200, trimTo: 0.7 } })
      const long = 'word '.repeat(Math.ceil((BLOCK_MAX_TOKENS * 4) / 5 / 2))
      const carrying = { editedByYou: true, carried: WORDS, text: `${long}\n\n${CARRIED_LINE}\n\n${WORDS}` }
      await held(3, 2, { level: 1, ...carrying })
      await db.summaries.update((await rows())[1].id, { editedByYou: false, carried: undefined, text: long })
      await db.summaries.update((await rows())[2].id, { editedByYou: false, carried: undefined, text: long })
      smallReply = async () => summaryJson('A short stack.')
      await prepareSummaries(id)
      const stacked = (await rows()).find((r) => r.level >= 2)!
      expect(stacked.text).toBe(`A short stack.\n\n${CARRIED_LINE}\n\n${WORDS}`)
      expect(stacked.carried).toBe(WORDS)
    })

    it('a clip cuts the model text and never his', async () => {
      await seed(32, 2000)
      const list = await held(8, 4)
      const longer = `${'His own long words. '.repeat(1000)}The end.`
      await summaries.edit(list[0].id, longer)
      smallReply = async () => summaryJson('model '.repeat(20000))
      await prepareSummaries(id)
      const [chapter] = await rows()
      expect(chapter.text.endsWith(`${CARRIED_LINE}\n\n${longer}`)).toBe(true)
      expect(chapter.text.length).toBeLessThan(longer.length + 20000)
    })

    it('he can still edit the row, and then it is all his', async () => {
      await seed(32, 2000)
      const list = await held(8, 4)
      await summaries.edit(list[2].id, WORDS)
      await prepareSummaries(id)
      const [chapter] = await rows()
      await summaries.edit(chapter.id, 'All mine now.')
      const [after] = await rows()
      expect(after.text).toBe('All mine now.')
      expect(after.carried).toBeUndefined()
    })
  })

  it('stacks when the block is over its cap, with a fixed slot', async () => {
    await seed(6, 2000)
    const long = 'word '.repeat(Math.ceil((BLOCK_MAX_TOKENS * 4) / 5 / 2))
    await storage.updateConversation(id, { context: { mode: 'messages', limit: 200, trimTo: 0.7 } })
    await held(3, 2, { level: 1, text: long })
    await prepareSummaries(id)
    expect(small[0].messages[0].content).toBe(STACK_PROMPT)
    expect(small[0].messages[1].content).toContain(long.trim().slice(0, 100))
    expect((await rows()).some((r) => r.level === 2)).toBe(true)
  })

  it('in message mode the cap is the plain one, not a count of messages', async () => {
    await seed(6, 2000)
    await storage.updateConversation(id, { context: { mode: 'messages', limit: 200, trimTo: 0.7 } })
    await held(3, 2, { level: 1, text: 'Short.' })
    await prepareSummaries(id)
    expect(small).toEqual([])
  })

  it('a failing rollup stops new chunks, and the next reply tries again', async () => {
    await seed(32, 2000)
    await held(8, 4)
    await seed(30, 2000)
    smallReply = async () => new Response('{}', { status: 500 })
    await prepareSummaries(id)
    expect(small).toHaveLength(1)
    expect(small[0].messages[0].content).toBe(CHAPTER_PROMPT)
    smallReply = async () => summaryJson('A chapter.')
    await prepareSummaries(id)
    expect(small[1].messages[0].content).toBe(CHAPTER_PROMPT)
    expect((await rows()).some((r) => r.level === 1)).toBe(true)
  })

  it('no block goes out while a rollup is due', async () => {
    await seed(32, 2000)
    await held(8, 4)
    await seed(30, 2000)
    const order = (await storage.listMessages(id))[33]
    await storage.updateConversation(id, { windowStartMessageId: order.id, windowStartOrder: order.order })
    smallReply = hangs
    await makeCold()
    await sendUserMessage(id, 'go', { reply: true, model: A })
    stopSummaries(id)
    expect(system(-1)).not.toContain('Summaries of earlier messages')
  })

  it('a merge of a flagged part stays flagged at the next run', async () => {
    await seed(32, 2000)
    const list = await held(8, 4)
    await summaries.edit(list[1].id, 'His words.')
    await editMessage((await storage.listMessages(id))[5].id, 'Changed.')
    await prepareSummaries(id)
    await prepareSummaries(id)
    const [chapter] = await rows()
    expect(chapter).toMatchObject({ level: 1, stale: true, editedByYou: true })
  })
})

describe('the window', () => {
  it('counts the block in the planner, so a full block cannot push a warm trim over the limit', async () => {
    await storage.updateConversation(id, { context: { mode: 'tokens', limit: LIMIT, trimTo: 0.9 } })
    await seed(20)
    await send()
    const filler = 'x '.repeat(1400)
    const messages = await storage.listMessages(id)
    await db.summaries.bulkPut(
      [0, 1, 2].map((i) => row({ fromOrder: i * 4 + 1, toOrder: (i + 1) * 4, sourceHash: spanHash(messages, i * 4 + 1, (i + 1) * 4), text: filler })),
    )
    await seed(6)
    await send()
    const request = main.at(-1)!
    const chars = JSON.stringify(request.messages.map((m) => m.content)).length
    expect((await chat()).summaryBlock).not.toBeNull()
    expect(chars / 4).toBeLessThanOrEqual(LIMIT)
  })

  it('the next send after a block lands reads warm', async () => {
    await seed(13)
    await send()
    await seed(8)
    await send()
    const block = (await chat()).summaryBlock
    expect(block).not.toBeNull()
    const write = vi.spyOn(storage, 'mutateConversation')
    await send()
    expect(write.mock.calls.filter(([, fn]) => 'summaryBlock' in fn({} as never))).toEqual([])
    write.mockRestore()
  })

  it('leaves summaries of what is still in the window out of the block', async () => {
    await seed(13)
    await send()
    await makeCold()
    await send()
    expect((await chat()).summaryBlock).toBeNull()
    expect(system(-1)).not.toContain('Summaries of earlier messages')
  })

  it('a reroll before the window sees no summary of what came later', async () => {
    await seed(13)
    await send()
    await seed(8)
    await send()
    const c = await chat()
    expect(c.summaryBlock).not.toBeNull()
    const early = (await storage.listMessages(id)).find((m) => m.role === 'assistant')!
    await generate(id, { kind: 'reroll', messageId: early.id }, A)
    expect(system(-1)).not.toContain('Summaries of earlier messages')
    expect((await chat()).summaryBlock).toBe(c.summaryBlock)
  })

  it('a reroll far back with a rollup due does not get the stored block', async () => {
    await seed(13)
    await send()
    await seed(8)
    await send()
    expect((await chat()).summaryBlock).not.toBeNull()
    // Eight chunks: a rollup is due, and a plain send would hold the stored block back.
    await db.summaries.clear()
    await held(8, 2)
    const early = (await storage.listMessages(id)).find((m) => m.role === 'assistant')!
    await generate(id, { kind: 'reroll', messageId: early.id }, A)
    expect(system(-1)).not.toContain('Summaries of earlier messages')
  })

  it('a broken hook leaves the send alone', async () => {
    await seed(13)
    await send()
    await makeCold()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const list = vi.spyOn(summaries, 'list').mockRejectedValue(new Error('broken'))
    await sendUserMessage(id, 'go', { reply: true, model: A })
    expect((await storage.listMessages(id)).at(-1)!.versions[0].status).toBe('done')
    list.mockRestore()
    await prepareSummaries(id)
    log.mockRestore()
  })
})

describe('Summarise earlier messages', () => {
  async function oldChat(): Promise<void> {
    const old = await seed(30)
    await storage.updateConversation(id, { windowStartMessageId: old[26].id, windowStartOrder: old[26].order })
  }

  it('summarises the trimmed part, newest first, with progress', async () => {
    await oldChat()
    const seen: number[] = []
    smallReply = async () => {
      seen.push(summaryState(id).done)
      return summaryJson('Done.')
    }
    await summariseEarlier(id)
    expect(seen.length).toBeGreaterThan(PASSES_PER_RUN)
    expect(seen.slice(0, 3)).toEqual([0, 1, 2])
    const list = await rows()
    expect(Math.max(...list.map((r) => r.toOrder))).toBe(26)
    expect(Math.min(...list.map((r) => r.fromOrder))).toBe(1)
    expect(small[0].messages[1].content).toContain('Message 2')
    expect(summaryState(id).running).toBe(false)
  })

  it('can be stopped, and the background leaves the rest alone', async () => {
    await oldChat()
    smallReply = async () => {
      stopSummaries(id)
      return summaryJson('Done.')
    }
    await summariseEarlier(id)
    expect(small).toHaveLength(1)
    smallReply = async () => summaryJson('Done.')
    await prepareSummaries(id)
    expect(await rows()).toEqual([])
    await summariseEarlier(id)
    expect((await rows()).length).toBeGreaterThan(1)
  })

  it('says why when there is no key', async () => {
    await oldChat()
    await storage.setSettings({ key: null })
    await summariseEarlier(id)
    expect(small).toEqual([])
    expect(summaryState(id).problem).not.toBeNull()
  })
})

describe('the summary model', () => {
  /** A source long enough not to matter. */
  const WIDE = 1_000_000

  it('clips a reply over 1.5 times its ask at a line end', () => {
    const lines = Array.from({ length: 400 }, (_, i) => `Line ${i} of the reply.`).join('\n')
    const out = clipSummary(lines, 2000, WIDE)
    expect(out.length).toBeLessThanOrEqual(3000)
    expect(out.length).toBeGreaterThan(2900)
    expect(lines.startsWith(out)).toBe(true)
    expect(lines[out.length]).toBe('\n')
    expect(clipSummary('Short.', 2000, WIDE)).toBe('Short.')
  })

  it('clips a reply with no line end at a word, without a lone half of an emoji', () => {
    const out = clipSummary('word '.repeat(1000), 2000, WIDE)
    expect(out.length).toBeLessThanOrEqual(3001)
    expect(out.endsWith('…')).toBe(true)
  })

  it('never clips below 1,500 characters, so a short late chunk keeps its events', () => {
    const events = Array.from({ length: 9 }, (_, i) => `- Event number ${i} of this part.`).join('\n')
    const reply = `### Events in order\n${events}\n\n### Open threads\n${'- A thread that stays open here.\n'.repeat(18)}`.trimEnd()
    expect(reply.length).toBeGreaterThan(800)
    expect(reply.length).toBeLessThan(1000)
    // A span of 3,000 and one of 1,000 ask for 450 and 150 characters.
    expect(clipSummary(reply, 450, 3000)).toBe(reply)
    expect(clipSummary(reply, 150, 1000)).toBe(reply)
    expect(clipSummary('x'.repeat(149), 90, 600).length).toBe(149)
  })

  it('never lets a reply run far past its source', () => {
    const reply = 'A line of padding on a very short span.\n'.repeat(60)
    const out = clipSummary(reply, 15, 100)
    expect(out.length).toBeLessThanOrEqual(400)
  })

  it('takes the cut from before the exact phrases, which cannot be written again', () => {
    const events = Array.from({ length: 300 }, (_, i) => `- Event ${i}`).join('\n')
    const reply = `### Characters and state\n- Mira\n\n### Events in order\n${events}\n\n### World facts\n- Kallioniemi\n\n### Exact phrases\n- "By salt and by silence."`
    const out = clipSummary(reply, 1000, WIDE)
    expect(out.length).toBeLessThanOrEqual(1500)
    expect(out.startsWith('### Characters and state')).toBe(true)
    expect(out.endsWith('### Exact phrases\n- "By salt and by silence."')).toBe(true)
  })

  it('leaves no heading with nothing under it', () => {
    const reply = `### One\n${'a'.repeat(1000)}\n\n### Two\n${'b'.repeat(1000)}`
    expect(clipSummary(reply, 800, WIDE)).toBe(`### One\n${'a'.repeat(1000)}`)
  })

  it('clips a part of exact phrases that is itself too long', () => {
    const lines = Array.from({ length: 300 }, (_, i) => `- "Phrase ${i}"`).join('\n')
    const out = clipSummary(`### Events\n- One\n\n### Exact phrases\n${lines}`, 1000, WIDE)
    expect(out.length).toBeLessThanOrEqual(1500)
    expect(out).toContain('### Exact phrases')
    expect(out).toContain('"Phrase 0"')
  })

  it('finds the heading however the model writes it', () => {
    const reply = `- Events in order:\n${'- One thing.\n'.repeat(400)}\n- World facts:\n- A fact.\n\n- Exact phrases:\n- "Kept."`
    const out = clipSummary(reply, 1000, WIDE)
    expect(out.endsWith('- Exact phrases:\n- "Kept."')).toBe(true)
    expect(out.length).toBeLessThanOrEqual(1500)
  })

  it('drops the length line when a model repeats it', async () => {
    await seed(13)
    smallReply = async () => summaryJson('### Events\n- One.\n\nLength: about 250 words.')
    await send()
    expect((await rows())[0].text).toBe('### Events\n- One.')
  })

  it('a model that overruns gets clipped before it is stored', async () => {
    await seed(13)
    smallReply = async () => summaryJson(Array.from({ length: 2000 }, (_, i) => `Line ${i}.`).join('\n'))
    await send()
    const [first] = await rows()
    expect(first.text.length).toBeLessThanOrEqual(2400 * 1.5)
  })

  it('names a model that cannot hold a long pass', () => {
    const small8k: ModelInfo = { ...A, contextLength: 8000 }
    expect(summaryProblem(small8k)).toContain('8k')
    expect(summaryProblem({ ...A, contextLength: 1_000_000 })).toBeNull()
    // Not in the catalog, or a context nobody listed: nothing is known, so nothing is said.
    expect(summaryProblem(undefined)).toBeNull()
    expect(summaryProblem({ ...A, contextLength: 0 })).toBeNull()
  })

  it('names a model that always thinks', () => {
    expect(summaryProblem({ ...A, contextLength: 1_000_000, mandatoryReasoning: true })).toMatch(/think/)
  })

  it('fails soft on a model too small for the pass, and sends nothing', async () => {
    const { getCatalog } = await import('../catalog')
    const spy = vi.spyOn(await import('../catalog'), 'getCatalog').mockReturnValue({ ...getCatalog(), models: [{ ...A, id: 'google/gemini-3.1-flash-lite', contextLength: 3000 }] })
    await seed(13)
    await send()
    expect(small).toEqual([])
    expect(summaryState(id).problem).toContain('3k')
    expect((await storage.listMessages(id)).at(-1)!.versions[0].status).toBe('done')
    spy.mockRestore()
  })
})

describe('backup', () => {
  it('a restore brings back the rows and the block together', async () => {
    await seed(13)
    await send()
    await seed(8)
    await send()
    const [block, list] = [(await chat()).summaryBlock, await rows()]
    expect(block).not.toBeNull()
    const file = await exportBackup()
    await deleteChat(id)
    await importBackup(file, 'replace')
    expect((await chat()).summaryBlock).toBe(block)
    expect(await rows()).toEqual(list)
  })

  it('a block with no rows clears at the next cold moment', async () => {
    await seed(13)
    await send()
    await seed(8)
    await send()
    await db.summaries.clear()
    await makeCold()
    await send()
    expect((await chat()).summaryBlock).toBeNull()
  })

  it('rows with no block land at the next cold moment', async () => {
    await seed(13)
    await send()
    await seed(8)
    await send()
    const block = (await chat()).summaryBlock
    await storage.updateConversation(id, { summaryBlock: null })
    await makeCold()
    await send()
    expect((await chat()).summaryBlock).toContain(block?.slice(0, 40))
  })

  it('a merge of an old file drops the chunks a chapter now holds', async () => {
    await seed(32, 2000)
    await held(8, 4)
    const file = await exportBackup()
    await prepareSummaries(id)
    expect(await rows()).toHaveLength(1)
    await importBackup(file, 'merge')
    expect(await rows()).toHaveLength(9)
    smallReply = async () => summaryJson('Should not run.')
    const passes = small.length
    await prepareSummaries(id)
    expect((await rows()).map((r) => r.level)).toEqual([1])
    expect(small).toHaveLength(passes)
  })
})

const refusal = () =>
  new Response(JSON.stringify({ choices: [{ message: { content: '' }, finish_reason: 'content_filter' }], usage: { prompt_tokens: 4000, completion_tokens: 0, cost: 0.001 } }), { status: 200 })

/** Trimmed messages that no row holds. */
async function uncovered(): Promise<number[]> {
  const start = (await chat()).windowStartOrder
  if (start === null) return []
  const list = await rows()
  return (await storage.listMessages(id)).filter((m) => m.order < start && !list.some((r) => r.fromOrder <= m.order && m.order <= r.toOrder)).map((m) => m.order)
}

describe('a trim before the first row', () => {
  it('is filled in once the model works again', async () => {
    smallReply = async () => new Response('{}', { status: 500 })
    await seed(13)
    await send()
    await seed(8)
    await send()
    expect((await chat()).windowStartOrder).not.toBeNull()
    expect(await rows()).toEqual([])
    smallReply = async () => summaryJson('Good.')
    for (let i = 0; i < 12; i++) {
      await seed(2)
      await send()
    }
    expect(await uncovered()).toEqual([])
  })

  it('is filled in when a lowered limit makes the first trim', async () => {
    await storage.updateConversation(id, { context: { mode: 'tokens', limit: 200000, trimTo: 0.7 } })
    await seed(30)
    await send()
    expect(small).toEqual([])
    await storage.updateConversation(id, { context: { mode: 'tokens', limit: LIMIT, trimTo: 0.7 } })
    await send()
    for (let i = 0; i < 8; i++) {
      await seed(2)
      await send()
    }
    expect(await uncovered()).toEqual([])
  })

  it('stores the floor before the first send trims', async () => {
    await seed(30)
    await send()
    expect((await chat()).windowStartOrder).not.toBeNull()
    expect((await chat()).summaryFrom).toBe(0)
    expect(small.length).toBeGreaterThan(0)
  })

  it('an old chat keeps its old history for the tap, and fills in only what leaves after that', async () => {
    const old = await seed(30)
    await storage.updateConversation(id, { windowStartMessageId: old[20].id, windowStartOrder: old[20].order })
    smallReply = async () => new Response('{}', { status: 500 })
    await send()
    expect((await chat()).summaryFrom).toBe(old[20].order)
    await seed(24)
    await send()
    const start = (await chat()).windowStartOrder!
    expect(start).toBeGreaterThan(old[20].order)
    smallReply = async () => summaryJson('Good.')
    for (let i = 0; i < 6; i++) {
      await seed(2)
      await send()
    }
    expect(Math.min(...(await rows()).map((r) => r.fromOrder))).toBe(old[20].order)
    const left = await uncovered()
    expect(left.length).toBeGreaterThan(0)
    expect(Math.max(...left)).toBeLessThan(old[20].order)
  })

  it('leaves no hole at the floor when the floor falls inside a chunk', async () => {
    const old = await seed(30)
    // Chunks here are 4 messages. Order 23 is in the middle of the one from 21 to 24.
    await storage.updateConversation(id, { windowStartMessageId: old[22].id, windowStartOrder: old[22].order })
    smallReply = async () => new Response('{}', { status: 500 })
    await send()
    expect((await chat()).summaryFrom).toBe(old[22].order)
    await seed(24)
    await send()
    smallReply = async () => summaryJson('Good.')
    for (let i = 0; i < 6; i++) {
      await seed(2)
      await send()
    }
    expect(Math.min(...(await rows()).map((r) => r.fromOrder))).toBe(old[22].order)
    expect(Math.max(...(await uncovered()))).toBeLessThan(old[22].order)
  })

  it('does not move the floor once it is stored', async () => {
    await send()
    await seed(21)
    await send()
    expect((await chat()).windowStartOrder).not.toBeNull()
    expect((await chat()).summaryFrom).toBe(0)
  })
})

describe('a span that always fails', () => {
  /** A chat with coverage under way, and one message the provider refuses. */
  async function refusedChat() {
    await seed(13)
    await send()
    await seed(8)
    await send()
    const [m] = await seed(1)
    await storage.mutateMessage(m.id, (x) => ({ ...x, versions: [{ ...x.versions[0], content: [{ type: 'text', text: 'FORBIDDEN '.repeat(50) }] }] }))
    const seen = { refused: 0 }
    smallReply = async (b) => {
      if (!b.messages[1].content.includes('FORBIDDEN')) return summaryJson('Good.')
      seen.refused++
      return refusal()
    }
    return { m, seen }
  }

  /** Replies until the run has reached the span and given up on it. */
  async function untilSkipped(seen: { refused: number }): Promise<void> {
    for (let i = 0; i < 30 && seen.refused < 3; i++) {
      await seed(2)
      await send()
    }
    expect(seen.refused).toBe(3)
  }

  it('leaves a hole, coverage goes on past it, and the bill stops growing', async () => {
    const { m, seen } = await refusedChat()
    for (let i = 0; i < 40; i++) {
      await seed(2)
      await send()
    }
    expect(seen.refused).toBe(3)
    const list = await rows()
    expect(list.some((r) => r.fromOrder <= m.order && m.order <= r.toOrder)).toBe(false)
    expect(Math.max(...list.map((r) => r.toOrder))).toBeGreaterThan(m.order + 40)
    expect(summaryState(id).skipped).toBe(1)
    const left = await uncovered()
    expect(left).toContain(m.order)
    // The hole, and what the last replies have not reached yet.
    expect(left.filter((n) => n > m.order + 20).length).toBeLessThan(25)
    expect((await chat()).summaryBlock).toContain('Good.')
  })

  it('gets one more try at each cold moment, and none on a warm reply', async () => {
    const { seen } = await refusedChat()
    await untilSkipped(seen)
    await makeCold()
    await send()
    expect(seen.refused).toBe(4)
    await send()
    await send()
    expect(seen.refused).toBe(4)
  })

  it('is written when it stops failing', async () => {
    const { m, seen } = await refusedChat()
    await untilSkipped(seen)
    smallReply = async () => summaryJson('Good.')
    await makeCold()
    await send()
    expect((await rows()).some((r) => r.fromOrder <= m.order && m.order <= r.toOrder)).toBe(true)
    expect(summaryState(id).skipped).toBe(0)
  })

  it('a chapter that always fails is left as chunks, later merges go round it, and the block still moves', async () => {
    await seed(34, 2000)
    await held(16, 2)
    const start = (await storage.listMessages(id))[32]
    await storage.updateConversation(id, { windowStartMessageId: start.id, windowStartOrder: start.order })
    let refused = 0
    smallReply = async (b) => {
      if (!b.messages[1].content.includes('Message 0 ')) return summaryJson('A chapter.')
      refused++
      return refusal()
    }
    for (let i = 0; i < 6; i++) await prepareSummaries(id)
    expect(refused).toBe(3)
    const list = await rows()
    expect(list.filter((r) => r.level === 0)).toHaveLength(8)
    expect(list.filter((r) => r.level === 1).map((r) => [r.fromOrder, r.toOrder])).toEqual([[17, 32]])
    await makeCold()
    await sendUserMessage(id, 'go', { reply: true, model: A })
    expect((await chat()).summaryBlock).toContain('A chapter.')
  })

  /** A skipped span that only the first model refuses. */
  async function skippedByOne(): Promise<{ m: Message; seen: { refused: number } }> {
    const { m, seen } = await refusedChat()
    await untilSkipped(seen)
    smallReply = async (b) => {
      if (b.model === 'google/gemini-3.1-flash-lite' && b.messages[1].content.includes('FORBIDDEN')) {
        seen.refused++
        return refusal()
      }
      return summaryJson('Good.')
    }
    return { m, seen }
  }
  const holds = async (m: Message) => (await rows()).some((r) => r.fromOrder <= m.order && m.order <= r.toOrder)

  it('a new model for the chat clears the count, so the tap tries the span at once', async () => {
    const { m, seen } = await skippedByOne()
    expect(summaryState(id).skipped).toBe(1)
    await chooseSummaryModel(id, 'c/other-model')
    expect((await chat()).summaryModel).toBe('c/other-model')
    expect(summaryState(id).skipped).toBe(0)
    await summariseEarlier(id)
    expect(await holds(m)).toBe(true)
    expect(seen.refused).toBe(3)
  })

  it('a new default clears the count too, for a chat that follows it', async () => {
    const { m } = await skippedByOne()
    await chooseDefaultSummaryModel('c/other-model')
    expect((await storage.getSettings()).summaryModel).toBe('c/other-model')
    expect(summaryState(id).skipped).toBe(0)
    await summariseEarlier(id)
    expect(await holds(m)).toBe(true)
  })

  it('picking the default for a chat clears its own row', async () => {
    await storage.updateConversation(id, { summaryModel: 'c/other-model' })
    await chooseSummaryModel(id, (await storage.getSettings()).summaryModel)
    expect((await chat()).summaryModel).toBeNull()
  })

  it('picking the model it already has clears nothing', async () => {
    const { seen } = await refusedChat()
    await untilSkipped(seen)
    await chooseSummaryModel(id, (await storage.getSettings()).summaryModel)
    expect(summaryState(id).skipped).toBe(1)
    await chooseDefaultSummaryModel((await storage.getSettings()).summaryModel)
    expect(summaryState(id).skipped).toBe(1)
  })

  it('a dropped reply counts too, so a pass that can never land stops', async () => {
    await seed(40, 2000)
    const list = await held(8, 4)
    const messages = await storage.listMessages(id)
    await db.summaries.put(row({ level: 1, fromOrder: 30, toOrder: 36, sourceHash: spanHash(messages, 30, 36) }))
    for (let i = 0; i < 6; i++) await prepareSummaries(id)
    expect(small.filter((b) => b.messages[0].content === CHAPTER_PROMPT)).toHaveLength(3)
    expect(await summaries.list(id)).toHaveLength(list.length + 1)
  })

  it('a pass that hangs is given up on, counts as a failure, and frees the run', async () => {
    await seed(13)
    const real = globalThis.setTimeout
    const clock = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => real(fn, ms === PASS_MS ? 5 : ms)) as typeof setTimeout)
    const fetchFn = vi.mocked(fetch)
    fetchFn.mockImplementation(async (_url, init) => hangs({} as Body, (init as RequestInit).signal ?? undefined))
    for (let i = 0; i < 4; i++) await prepareSummaries(id)
    clock.mockRestore()
    expect(fetchFn).toHaveBeenCalledTimes(3)
    expect(summaryState(id).skipped).toBe(1)
    expect(summaryState(id).running).toBe(false)
  })

  it('a stop is not a failure', async () => {
    await seed(13)
    smallReply = async () => {
      stopSummaries(id)
      return summaryJson('Too late.')
    }
    for (let i = 0; i < 4; i++) await prepareSummaries(id)
    expect(small).toHaveLength(4)
    expect(summaryState(id).skipped).toBe(0)
  })
})

describe('off means off', () => {
  async function tap(flip: () => Promise<void>): Promise<void> {
    const old = await seed(30)
    await storage.updateConversation(id, { windowStartMessageId: old[26].id, windowStartOrder: old[26].order })
    smallReply = async () => {
      if (small.length === 1) await flip()
      return summaryJson('Done.')
    }
    await summariseEarlier(id)
  }

  it('compaction switched off stops the tap at its next pass', async () => {
    await tap(() => setAbility(id, 'compaction', false))
    expect(small).toHaveLength(1)
  })

  it('Plain switched on stops the tap at its next pass', async () => {
    await tap(() => setPlain(id, true))
    expect(small).toHaveLength(1)
  })

  it('a new summary model counts from the next pass', async () => {
    await tap(() => storage.updateConversation(id, { summaryModel: 'c/own-model' }).then(() => undefined))
    expect(small.length).toBeGreaterThan(1)
    expect(small[1].model).toBe('c/own-model')
  })
})
