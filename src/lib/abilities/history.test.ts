import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fallbackModelInfo, type ModelInfo } from '../catalog'
import { pointerFor } from '../retention'
import { MAX_QUERY_WORDS, searchIndex } from '../search/termIndex'
import { generate, sendUserMessage } from '../send'
import { db, newId, storage } from '../storage'
import type { ContentPart, Message, ToolPart, Version } from '../types'
import { withActive, withNewVersion, editedVersion } from '../versions'
import { historyAbility, MAX_READS_PER_TURN, MAX_SEARCHES_PER_TURN } from './history'
import { notesAbility } from './notes'
import { activeAbilities, describeStep, enabledAbilities, readsOnly, toolsFor, writesNotes, type AbilityCtx } from './registry'

const T: ModelInfo = { ...fallbackModelInfo('t/tools'), tools: true }
const NO_TOOLS: ModelInfo = { ...fallbackModelInfo('p/plain'), tools: false }
const CAP = 6000

let chat: string

const version = (content: ContentPart[]): Version => ({ id: newId(), content, status: 'done', createdAt: 1 })
const text = (t: string): Version => version([{ type: 'text', text: t }])

/** A message and its index row. */
async function say(t: string, role: 'user' | 'assistant' = 'user', createdAt?: number): Promise<Message> {
  const m = await storage.appendMessage(chat, role, text(t))
  if (createdAt !== undefined) {
    m.createdAt = createdAt
    await db.messages.update(m.id, { createdAt })
  }
  await searchIndex.index(m.id)
  return m
}

const ctx = async (startId: string | null, over: Partial<AbilityCtx> = {}): Promise<AbilityCtx> => ({
  conversationId: chat,
  messageId: 'reply',
  callId: 'c1',
  model: T.id,
  key: 'test-key',
  signal: new AbortController().signal,
  wholeCopy: () => false,
  history: await storage.listMessages(chat),
  startId,
  later: [],
  callsMade: () => 0,
  ...over,
})
const search = async (args: unknown, startId: string | null, over?: Partial<AbilityCtx>): Promise<string> =>
  historyAbility.run('history_search', args, await ctx(startId, over))
const read = async (args: unknown, startId: string | null, over?: Partial<AbilityCtx>): Promise<string> =>
  historyAbility.run('history_read', args, await ctx(startId, over))

/** The ids of the lines a result marks as hits. */
const hits = (out: string): string[] => [...out.matchAll(/^> #(\S+) order/gm)].map((m) => m[1])

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const small = (content: string | null, usage: unknown = { prompt_tokens: 100, completion_tokens: 20, cost: 0.002 }) =>
  json({ choices: [{ message: { content }, finish_reason: 'stop' }], usage })
function stubSmall(content: string | null = 'Mira left the harbour [#x].') {
  const f = vi.fn(async (_url: string, _init: RequestInit) => small(content))
  vi.stubGlobal('fetch', f)
  return f
}
const bodyOf = (f: { mock: { calls: unknown[][] } }, i: number) =>
  JSON.parse((f.mock.calls[i][1] as RequestInit).body as string) as {
    model: string
    tools?: unknown[]
    messages: { role: string; content: string; tool_call_id?: string }[]
  }

const enc = new TextEncoder()
function sse(lines: string[]): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(lines.join('')))
        c.close()
      },
    }),
    { status: 200 },
  )
}
const ev = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`
const usageLine = ev({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 5, cost: 0 } })
const toolTurn = (calls: { id: string; name: string; args: unknown }[]) =>
  sse([
    ev({
      choices: [
        {
          delta: {
            tool_calls: calls.map((c, index) => ({ index, id: c.id, function: { name: c.name, arguments: JSON.stringify(c.args) } })),
          },
        },
      ],
    }),
    ev({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
    usageLine,
    'data: [DONE]\n\n',
  ])
const textTurn = (t: string) =>
  sse([ev({ choices: [{ delta: { content: t } }] }), ev({ choices: [{ delta: {}, finish_reason: 'stop' }] }), usageLine, 'data: [DONE]\n\n'])

/** Plays these replies in turn, one for each request. */
function stubTurns(...turns: (() => Response)[]) {
  const f = vi.fn(async (_url: string, _init: RequestInit) => (turns.shift() ?? (() => textTurn('done')))())
  vi.stubGlobal('fetch', f)
  return f
}
const steps = async (): Promise<ToolPart[]> => {
  const all = await storage.listMessages(chat)
  const last = all.at(-1)!
  return last.versions[last.activeVersion].content.filter((p): p is ToolPart => p.type === 'tool')
}

beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()))
  await storage.setSettings({ key: 'test-key' })
  chat = (await storage.createConversation({ nextModel: T.id })).id
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('history_search', () => {
  it('searches only outside the window', async () => {
    const old = await say('the harbour at dawn')
    await say('plain words')
    const start = await say('the harbour at noon')
    await say('the harbour at night')
    const out = await search({ query: 'harbour' }, start.id)
    expect(hits(out)).toEqual([old.id])
    expect(out).toMatch(/^Found 1 message /)
    expect(out).not.toContain('noon')
  })

  it('a pinned message before the window counts as in the window', async () => {
    const old = await say('the harbour at dawn')
    const pinned = await say('the harbour pinned')
    await db.messages.update(pinned.id, { pinned: true })
    const start = await say('now')
    expect(hits(await search({ query: 'harbour' }, start.id))).toEqual([old.id])
  })

  it('finds older hits when the newest hits fill the window', async () => {
    const old = await say('the harbour at dawn')
    await say('a line between')
    const inWindow = await Promise.all(Array.from({ length: 40 }, () => say('harbour harbour harbour')))
    const start = [...inWindow].sort((a, b) => a.order - b.order)[0]
    expect(hits(await search({ query: 'harbour' }, start.id))).toEqual([old.id])
  })

  it('reads no more rows than it wants, with the window full of hits', async () => {
    const old = await say('the harbour at dawn')
    await say('a line between')
    const inWindow = await Promise.all(Array.from({ length: 300 }, () => say('harbour harbour harbour')))
    const start = [...inWindow].sort((a, b) => a.order - b.order)[0]
    const read = vi.spyOn(db.table('searchDocs'), 'bulkGet')
    expect(hits(await search({ query: 'harbour' }, start.id))).toEqual([old.id])
    expect(read).toHaveBeenCalledOnce()
    // Five hits, and one to know if there are more.
    expect(read.mock.calls[0][0].length).toBeLessThanOrEqual(6)
    read.mockRestore()
  })

  it('asks for the smaller of the two lists of ids', async () => {
    const old = await say('the harbour at dawn')
    await say('a line between')
    const late = await say('the last line of the window')
    const spy = vi.spyOn(searchIndex, 'search')
    await search({ query: 'harbour' }, late.id)
    expect(spy.mock.calls[0][3]).toMatchObject({ exclude: [late.id] })
    await search({ query: 'harbour' }, late.id, { later: ['x1', 'x2', 'x3'] })
    expect(spy.mock.calls[1][3]).toMatchObject({ only: [old.id, expect.any(String)] })
    spy.mockRestore()
  })

  it('a word over the row cap says so, and does not say it found nothing', async () => {
    await say('Mira sailed')
    const start = await say('window')
    const spy = vi.spyOn(searchIndex, 'search').mockImplementation(async (_c, _q, _l, options) => {
      options?.onCapped?.(['mira'])
      return []
    })
    const out = await search({ query: 'Mira harbour' }, start.id)
    spy.mockRestore()
    expect(out).not.toMatch(/Found 0/)
    expect(out).toMatch(/"mira" is very common/)
    expect(out).toMatch(/rarer word/)
  })

  it('a word at the cap with hits reads as usual', async () => {
    const hit = await say('Mira sailed')
    const start = await say('window')
    const real = searchIndex.search.bind(searchIndex)
    const spy = vi.spyOn(searchIndex, 'search').mockImplementation(async (c, q, l, options) => {
      options?.onCapped?.(['mira'])
      return real(c, q, l, options)
    })
    const out = await search({ query: 'Mira' }, start.id)
    spy.mockRestore()
    expect(hits(out)).toEqual([hit.id])
    expect(out).not.toMatch(/very common/)
  })

  it('says when the index is still being built', async () => {
    await say('plain')
    const start = await say('window')
    const note = 'The search index is still being built, so older messages can be missing.'
    expect(await search({ query: 'zanzibar' }, start.id)).toContain(note)
    while (!(await searchIndex.backfill(1000)));
    expect(await search({ query: 'zanzibar' }, start.id)).not.toContain(note)
  })

  it('says so when the whole chat is in the window', async () => {
    await say('the harbour at dawn')
    const out = await search({ query: 'harbour' }, null)
    expect(out).toMatch(/^Found 0 messages/)
    expect(out).toMatch(/in your window/)
  })

  it('returns the hit with one neighbour each side, and ids', async () => {
    const far = await say('far away')
    const before = await say('what about the boats', 'user')
    const hit = await say('Mira sailed at dawn', 'assistant')
    const after = await say('and then what', 'user')
    const start = await say('the window starts here')
    const out = await search({ query: 'Mira' }, start.id)
    expect(hits(out)).toEqual([hit.id])
    expect(out).toContain(`> #${hit.id} order ${hit.order} assistant: Mira sailed at dawn`)
    expect(out).toContain(`#${before.id} order ${before.order} user: what about the boats`)
    expect(out).toContain(`#${after.id} order ${after.order} user: and then what`)
    expect(out).not.toContain(far.id)
    expect(out).not.toContain(start.id)
  })

  it('a neighbour may be inside the window', async () => {
    const hit = await say('Mira sailed at dawn')
    const start = await say('the first line you can see')
    const out = await search({ query: 'Mira' }, start.id)
    expect(hits(out)).toEqual([hit.id])
    expect(out).toContain('the first line you can see')
  })

  it('a neighbour skips dividers and messages with no text', async () => {
    const before = await say('line before')
    const divider = await storage.appendMessage(chat, 'divider', version([]))
    const hit = await say('Mira sailed')
    await storage.appendMessage(chat, 'assistant', version([]))
    const after = await say('line after')
    const start = await say('window')
    const out = await search({ query: 'Mira' }, start.id)
    expect(hits(out)).toEqual([hit.id])
    expect(out).toContain(before.id)
    expect(out).toContain(after.id)
    expect(out).not.toContain(divider.id)
  })

  it('hits that touch share their lines, in chat order', async () => {
    const one = await say('Mira one')
    const two = await say('Mira two')
    const start = await say('window')
    const out = await search({ query: 'Mira' }, start.id)
    expect(hits(out)).toEqual([one.id, two.id])
    expect(out.split(two.id)).toHaveLength(2)
  })

  it('never searches summaries', async () => {
    await say('plain text')
    const start = await say('window')
    await db.summaries.put({
      id: 's1',
      conversationId: chat,
      level: 0,
      fromOrder: 1,
      toOrder: 1,
      sourceHash: 'h',
      text: 'zanzibar happened',
      model: 'm',
      stale: false,
      editedByYou: false,
    })
    expect(await search({ query: 'zanzibar' }, start.id)).toMatch(/^Found 0 messages/)
  })

  it('only the active version counts', async () => {
    const m = await say('the old word zanzibar')
    const start = await say('window')
    await storage.mutateMessage(m.id, (x) => withNewVersion(x, editedVersion(x.versions[x.activeVersion], 'the new word mombasa')))
    await searchIndex.index(m.id)
    expect(hits(await search({ query: 'zanzibar' }, start.id))).toEqual([])
    expect(await search({ query: 'mombasa' }, start.id)).toContain('the new word mombasa')
    await storage.mutateMessage(m.id, (x) => withActive(x, 0))
    await searchIndex.index(m.id)
    expect(hits(await search({ query: 'zanzibar' }, start.id))).toEqual([m.id])
  })

  it('a row with no message behind it is no hit', async () => {
    const gone = await say('zanzibar went away')
    const start = await say('window')
    const history = await storage.listMessages(chat)
    await storage.deleteMessage(gone.id)
    expect(hits(await search({ query: 'zanzibar' }, start.id, { history: history.filter((m) => m.id !== gone.id) }))).toEqual([])
  })

  it('caps a result, with the hit shown where the word is', async () => {
    for (let i = 0; i < 12; i++) {
      await say('neighbour words '.repeat(800))
      await say(`${'filler words '.repeat(800)} the rare zanzibar here ${'more words '.repeat(800)}`)
    }
    const start = await say('window')
    const out = await search({ query: 'zanzibar' }, start.id)
    expect(hits(out).length).toBeGreaterThan(1)
    expect(out.length).toBeLessThanOrEqual(CAP)
    expect(out).toMatch(/> #\S+ order \d+ user: …[^\n]*the rare zanzibar here[^\n]*…$/m)
    expect(out).toMatch(/history_read/)
    expect(out).toMatch(/There are more/)
  })

  it('stays under the cap with the index note on', async () => {
    for (let i = 0; i < 12; i++) await say(`${'filler '.repeat(800)} zanzibar ${'more '.repeat(800)}`)
    const start = await say('window')
    const out = await search({ query: 'zanzibar' }, start.id)
    expect(out).toMatch(/still being built/)
    expect(out.length).toBeLessThanOrEqual(CAP)
  })

  it('cuts no emoji in two', async () => {
    await say('😀'.repeat(3000) + ' zanzibar ' + '😀'.repeat(3000))
    const start = await say('window')
    const out = await search({ query: 'zanzibar' }, start.id)
    expect(out).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/)
  })

  it('needs a query, and says what to do', async () => {
    for (const args of [{}, { query: '  ' }, { query: 3 }, null, 'text']) {
      expect(await search(args, null)).toMatch(/^Error: history_search needs a query/)
    }
  })

  it('a query with no hit says what to try, and that is not an error', async () => {
    await say('plain')
    const start = await say('window')
    const out = await search({ query: 'zanzibar' }, start.id)
    expect(out).toMatch(/^Found 0 messages for "zanzibar"/)
    expect(out).toMatch(/other forms/)
  })

  it('the fifth search in a turn is refused with a next step', async () => {
    await say('Mira sailed')
    const start = await say('window')
    expect(MAX_SEARCHES_PER_TURN).toBe(4)
    expect(hits(await search({ query: 'Mira' }, start.id, { callsMade: () => 3 }))).toHaveLength(1)
    const out = await search({ query: 'Mira' }, start.id, { callsMade: (name) => (name === 'history_search' ? 4 : 0) })
    expect(out).toMatch(/^Error: /)
    expect(out).toMatch(/history_read|Answer/)
  })

  it('a refused search does no search', async () => {
    const spy = vi.spyOn(searchIndex, 'search')
    await search({ query: 'Mira' }, null, { callsMade: () => 4 })
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('a stop while the search runs ends the tool with no digest', async () => {
    await say('Mira sailed')
    const start = await say('window')
    const stop = new AbortController()
    const real = searchIndex.search.bind(searchIndex)
    const spy = vi.spyOn(searchIndex, 'search').mockImplementation(async (...a) => {
      stop.abort()
      return real(...a)
    })
    const f = stubSmall()
    await search({ query: 'Mira', digest: 'What happened?' }, start.id, { signal: stop.signal })
    expect(f).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})

describe('digest', () => {
  const add = async () => {
    const hit = await say('Mira left the harbour')
    const start = await say('window')
    return { hit, start }
  }

  it("digest returns the small model's text with ids, and counts its usage", async () => {
    const { hit, start } = await add()
    const f = stubSmall()
    const out = await search({ query: 'Mira', digest: 'What happened with Mira?' }, start.id)
    expect(out).toMatch(/^Found 1 message /)
    expect(out).toContain('Mira left the harbour [#x].')
    expect(hits(out)).toEqual([hit.id])

    expect(f).toHaveBeenCalledOnce()
    const [url, init] = f.mock.calls[0]
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions')
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer test-key')
    const body = bodyOf(f, 0)
    expect(body.model).toBe('google/gemini-3.1-flash-lite')
    expect(body.messages[1].content).toContain('What happened with Mira?')
    expect(body.messages[1].content).toContain('Mira left the harbour')
    expect(body.messages[1].content).toContain(hit.id)

    expect((await storage.getConversation(chat))!.totals).toMatchObject({ promptTokens: 100, completionTokens: 20, cost: 0.002 })
  })

  it('uses the summary model from the settings', async () => {
    const { start } = await add()
    await storage.setSettings({ summaryModel: 'x/other' })
    const f = stubSmall()
    await search({ query: 'Mira', digest: 'Who?' }, start.id)
    expect(bodyOf(f, 0).model).toBe('x/other')
  })

  it('two digests at once both count', async () => {
    const { start } = await add()
    stubSmall()
    await Promise.all([search({ query: 'Mira', digest: 'One?' }, start.id), search({ query: 'Mira', digest: 'Two?' }, start.id)])
    expect((await storage.getConversation(chat))!.totals.promptTokens).toBe(200)
  })

  it('a failed digest returns plain hits', async () => {
    const { hit, start } = await add()
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: { message: 'Down' } }, 500)))
    const out = await search({ query: 'Mira', digest: 'What happened?' }, start.id)
    expect(out).not.toMatch(/^Error:/)
    expect(hits(out)).toEqual([hit.id])
    expect(out).toContain('Mira left the harbour')
    expect(out).toMatch(/digest did not work/)
  })

  it('an empty digest returns plain hits, and what it cost still counts', async () => {
    const { hit, start } = await add()
    stubSmall(null)
    expect(hits(await search({ query: 'Mira', digest: 'What happened?' }, start.id))).toEqual([hit.id])
    expect((await storage.getConversation(chat))!.totals.promptTokens).toBe(100)
  })

  it('no hit means no model call', async () => {
    const { start } = await add()
    const f = stubSmall()
    expect(await search({ query: 'zanzibar', digest: 'What?' }, start.id)).toMatch(/^Found 0/)
    expect(f).not.toHaveBeenCalled()
  })

  it('a blank digest field means no digest', async () => {
    const { hit, start } = await add()
    const f = stubSmall()
    expect(hits(await search({ query: 'Mira', digest: ' ' }, start.id))).toEqual([hit.id])
    expect(await search({ query: 'Mira', digest: null }, start.id)).toContain('Mira left the harbour')
    expect(f).not.toHaveBeenCalled()
  })

  it('reads more hits than a plain result, and a capped amount', async () => {
    for (let i = 0; i < 40; i++) await say(`${'word '.repeat(2000)} zanzibar${i} ${'word '.repeat(2000)}`)
    const start = await say('window')
    const f = stubSmall('x'.repeat(50_000))
    const out = await search({ query: 'zanzibar', digest: 'What?' }, start.id)
    const prompt = bodyOf(f, 0).messages[1].content
    expect(prompt.length).toBeGreaterThan(CAP)
    expect(prompt.slice(prompt.indexOf('\n> ')).length).toBeLessThanOrEqual(13_000)
    expect(out.length).toBeLessThanOrEqual(CAP)
    expect(hits(out).length).toBeGreaterThan(5)
  })

  /** `count` messages that hold one word, and the window after them. */
  async function many(count: number): Promise<{ all: Message[]; start: Message }> {
    const all: Message[] = []
    // Ranking uses timestamps. Fast runners can append several messages in one millisecond;
    // give this chronological fixture distinct times instead of relying on wall-clock speed.
    for (let i = 0; i < count; i++) all.push(await say(`Mira step ${i}`, 'user', i + 1))
    return { all, start: await say('window') }
  }
  const ordersOf = (out: string): number[] => [...out.matchAll(/^> #\S+ order (\d+) /gm)].map((m) => Number(m[1]))

  it('a wide look reads across the chat, not only its end', async () => {
    const { start } = await many(60)
    const f = stubSmall()
    const out = await search({ query: 'Mira', digest: 'What happened?' }, start.id)
    const orders = ordersOf(out)
    expect(orders).toHaveLength(12)
    // Ties go to the newest, so 40 hits reach back to order 21.
    expect(orders[0]).toBe(21)
    expect(orders.at(-1)).toBe(60)
    expect(orders.filter((o) => o < 49).length).toBeGreaterThanOrEqual(8)
    for (let i = 1; i < orders.length; i++) expect(orders[i] - orders[i - 1]).toBeLessThanOrEqual(5)
    expect(bodyOf(f, 0).messages[1].content).toContain('Mira step 20')
  })

  it('says how much it read of how much it found', async () => {
    const { start } = await many(60)
    const f = stubSmall()
    const out = await search({ query: 'Mira', digest: 'What happened?' }, start.id)
    expect(out).toMatch(/^Found more than 40 messages for "Mira"\. Read 12 of more than 40 hits/)
    expect(bodyOf(f, 0).messages[1].content).toMatch(/12 of more than 40 hits/)
    expect(bodyOf(f, 0).messages[0].content).toMatch(/a part of the chat/)
  })

  it('gives true numbers when all the hits fit in what it fetched', async () => {
    const { start } = await many(23)
    const f = stubSmall()
    const out = await search({ query: 'Mira', digest: 'What happened?' }, start.id)
    expect(out).toMatch(/^Found 23 messages for "Mira"\. Read 12 of 23 hits/)
    expect(ordersOf(out)[0]).toBe(1)
    expect(ordersOf(out).at(-1)).toBe(23)
    expect(bodyOf(f, 0).messages[1].content).toMatch(/12 of 23 hits/)
  })

  it('reads all the hits when they fit, and says nothing of a part', async () => {
    const { start } = await many(5)
    stubSmall()
    const out = await search({ query: 'Mira', digest: 'What happened?' }, start.id)
    expect(out).toMatch(/^Found 5 messages for "Mira"\. A small model read them/)
    expect(ordersOf(out)).toEqual([1, 2, 3, 4, 5])
  })

  it('a failed wide look gives the plain hits by rank', async () => {
    const { start } = await many(60)
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: { message: 'Down' } }, 500)))
    const out = await search({ query: 'Mira', digest: 'What happened?' }, start.id)
    expect(ordersOf(out)).toEqual([56, 57, 58, 59, 60])
    expect(out).toMatch(/There are more/)
  })

  it('sends a limit on the reply', async () => {
    const { start } = await add()
    const f = stubSmall()
    await search({ query: 'Mira', digest: 'What?' }, start.id)
    expect((bodyOf(f, 0) as unknown as { max_tokens: number }).max_tokens).toBe(1500)
  })

  it('only what the search returned goes to the small model', async () => {
    await say('a secret with no link to the question')
    await say('in between')
    await say('more in between')
    await say('Mira left')
    const start = await say('a window secret')
    const f = stubSmall()
    await search({ query: 'Mira', digest: 'What?' }, start.id)
    const sent = JSON.stringify(bodyOf(f, 0).messages)
    expect(sent).not.toContain('a secret with no link')
  })

  it('a stop during the digest ends the tool at once', async () => {
    const { start } = await add()
    const stop = new AbortController()
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
            stop.abort()
          }),
      ),
    )
    await expect(search({ query: 'Mira', digest: 'What?' }, start.id, { signal: stop.signal })).resolves.toEqual(expect.any(String))
    expect((await storage.getConversation(chat))!.totals.promptTokens).toBe(0)
  })
})

describe('history_read', () => {
  it('reads messages by id, whole, with one neighbour each side', async () => {
    const before = await say('line before')
    const m = await say(`first line\n\n${'long words '.repeat(100)}\nlast line`, 'assistant')
    const after = await say('line after')
    const start = await say('window')
    const out = await read({ ids: [m.id] }, start.id)
    expect(out).toMatch(/^Read 1 message\./)
    expect(hits(out)).toEqual([m.id])
    expect(out).toContain(m.versions[0].content[0].type === 'text' ? m.versions[0].content[0].text : '')
    expect(out).toContain(before.id)
    expect(out).toContain(after.id)
  })

  it('takes ids as a comma list, and orders as text', async () => {
    const a = await say('one')
    const b = await say('two')
    const start = await say('window')
    expect(hits(await read({ ids: `${a.id}, ${b.id}` }, start.id))).toEqual([a.id, b.id])
    expect(hits(await read({ fromOrder: String(a.order), toOrder: String(b.order) }, start.id))).toEqual([a.id, b.id])
  })

  it('reads a range of orders, in either direction', async () => {
    const a = await say('one')
    const b = await say('two')
    const c = await say('three')
    const start = await say('window')
    expect(hits(await read({ fromOrder: a.order, toOrder: b.order }, start.id))).toEqual([a.id, b.id])
    expect(hits(await read({ fromOrder: b.order, toOrder: a.order }, start.id))).toEqual([a.id, b.id])
    expect(hits(await read({ fromOrder: c.order }, start.id))).toEqual([c.id])
    expect(hits(await read({ toOrder: c.order }, start.id))).toEqual([c.id])
  })

  it('a range stops at the window, and says so', async () => {
    const a = await say('one')
    const start = await say('window words')
    const out = await read({ fromOrder: a.order, toOrder: start.order }, start.id)
    expect(hits(out)).toEqual([a.id])
    expect(out).toMatch(/1 of those is in your window/)
  })

  it('a message in the window comes back as a short line', async () => {
    await say('one')
    const start = await say('window words')
    const out = await read({ ids: [start.id] }, start.id)
    expect(out).toMatch(/^Read 0 messages\./)
    expect(out).toMatch(/in your window/)
    expect(out).not.toContain('window words')
  })

  it('an unknown id is named, next to what it did find', async () => {
    const a = await say('one')
    const start = await say('window')
    const out = await read({ ids: [a.id, 'nope'] }, start.id)
    expect(hits(out)).toEqual([a.id])
    expect(out).toContain('nope')
    expect(await read({ ids: ['nope'] }, start.id)).toMatch(/^Error: .*history_search/)
    expect(await read({ fromOrder: 900, toOrder: 901 }, start.id)).toMatch(/^Error: .*history_search/)
  })

  it('needs ids or orders, and says what to do', async () => {
    for (const args of [{}, { ids: [] }, { ids: '  ' }, { fromOrder: 'x' }, null]) {
      expect(await read(args, null)).toMatch(/^Error: history_read needs ids/)
    }
  })

  it('a long read comes in pages of the cap, and each page can be reached', async () => {
    const tail = 'the very last words'
    const m = await say(`${'word '.repeat(3000)}${tail}`)
    const start = await say('window')
    const one = await read({ ids: [m.id] }, start.id)
    expect(one.length).toBeLessThanOrEqual(CAP)
    expect(one).toMatch(/Page 1 of 3\./)
    expect(one).toMatch(/page 2/)
    const three = await read({ ids: [m.id], page: 3 }, start.id)
    expect(three.length).toBeLessThanOrEqual(CAP)
    expect(three).toContain(tail)
    expect(await read({ ids: [m.id], page: 9 }, start.id)).toMatch(/^Error: There are 3 pages/)
  })

  it('the ninth read in a reply is refused with a next step', async () => {
    const m = await say('one')
    const start = await say('window')
    expect(MAX_READS_PER_TURN).toBe(8)
    expect(hits(await read({ ids: [m.id] }, start.id, { callsMade: (name) => (name === 'history_search' ? 9 : 7) }))).toEqual([m.id])
    const out = await read({ ids: [m.id] }, start.id, { callsMade: (name) => (name === 'history_read' ? 8 : 0) })
    expect(out).toMatch(/^Error: /)
    expect(out).toMatch(/[Aa]nswer now/)
  })

  it('takes an id with the # it was shown with', async () => {
    const m = await say('one')
    const start = await say('window')
    expect(hits(await read({ ids: [`#${m.id}`] }, start.id))).toEqual([m.id])
  })
})

describe('in a real send', () => {
  /** A chat with a stored window start, and a hit on each side of it. */
  async function windowed(): Promise<{ old: Message; start: Message }> {
    const old = await say('Mira sailed at dawn')
    await say('a line', 'assistant')
    const start = await say('Mira came back at night')
    await say('that is nice', 'assistant')
    await storage.updateConversation(chat, { windowStartMessageId: start.id, windowStartOrder: start.order })
    return { old, start }
  }

  it('the window is the one the send used', async () => {
    const { old } = await windowed()
    const f = stubTurns(() => toolTurn([{ id: 'c1', name: 'history_search', args: { query: 'Mira' } }]), () => textTurn('ok'))
    await sendUserMessage(chat, 'what about Mira', { reply: true, model: T })
    const [step] = await steps()
    expect(step).toMatchObject({ name: 'history_search', status: 'done' })
    expect(hits(step.result)).toEqual([old.id])
    expect(step.result).not.toContain('at night')
    const last = bodyOf(f, 1).messages.at(-1)!
    expect(last).toMatchObject({ role: 'tool', content: step.result })
  })

  it('the tools stay the same bytes between rounds', async () => {
    await windowed()
    const f = stubTurns(() => toolTurn([{ id: 'c1', name: 'history_search', args: { query: 'Mira' } }]), () => textTurn('ok'))
    await sendUserMessage(chat, 'what about Mira', { reply: true, model: T })
    const names = bodyOf(f, 0).tools as { function: { name: string } }[]
    expect(names.map((t) => t.function.name)).toEqual([...notesAbility.tools, ...historyAbility.tools].map((t) => t.name))
    expect(JSON.stringify(bodyOf(f, 1).tools)).toBe(JSON.stringify(bodyOf(f, 0).tools))
  })

  it('the fifth search of a reply is refused, also in one round', async () => {
    await windowed()
    const calls = Array.from({ length: 6 }, (_, i) => ({ id: `c${i}`, name: 'history_search', args: { query: 'Mira' } }))
    stubTurns(() => toolTurn(calls.slice(0, 2)), () => toolTurn(calls.slice(2)), () => textTurn('ok'))
    await sendUserMessage(chat, 'what about Mira', { reply: true, model: T })
    const done = await steps()
    expect(done.map((p) => p.status)).toEqual(['done', 'done', 'done', 'done', 'error', 'error'])
    expect(done[4].result).toMatch(/^Error: /)
  })

  it('reads count apart from searches, also in one round', async () => {
    const { old } = await windowed()
    const reads = Array.from({ length: 9 }, (_, i) => ({ id: `r${i}`, name: 'history_read', args: { ids: [old.id] } }))
    const searches = Array.from({ length: 4 }, (_, i) => ({ id: `s${i}`, name: 'history_search', args: { query: 'Mira' } }))
    stubTurns(() => toolTurn([...searches, ...reads]), () => textTurn('ok'))
    await sendUserMessage(chat, 'what about Mira', { reply: true, model: T })
    const done = await steps()
    expect(done.map((p) => p.status)).toEqual([...Array(12).fill('done'), 'error'])
  })

  it('a search with no query does not use up a search', async () => {
    await windowed()
    const bad = Array.from({ length: 5 }, (_, i) => ({ id: `c${i}`, name: 'history_search', args: {} }))
    const good = { id: 'g', name: 'history_search', args: { query: 'Mira' } }
    stubTurns(() => toolTurn([...bad, good]), () => textTurn('ok'))
    await sendUserMessage(chat, 'what about Mira', { reply: true, model: T })
    expect((await steps()).at(-1)!.status).toBe('done')
  })

  it('a Continue starts the count again, as rounds do', async () => {
    await windowed()
    const calls = Array.from({ length: 4 }, (_, i) => ({ id: `c${i}`, name: 'history_search', args: { query: 'Mira' } }))
    stubTurns(() => toolTurn(calls), () => textTurn('ok'))
    await sendUserMessage(chat, 'what about Mira', { reply: true, model: T })
    const reply = (await storage.listMessages(chat)).at(-1)!
    stubTurns(() => toolTurn([{ id: 'c9', name: 'history_search', args: { query: 'Mira' } }]), () => textTurn('more'))
    await generate(chat, { kind: 'continue', messageId: reply.id }, T)
    expect((await steps()).at(-1)!).toMatchObject({ callId: 'c9', status: 'done' })
  })

  it('a reroll searches what came before it, not what came after', async () => {
    const old = await say('Mira sailed at dawn')
    await say('a line', 'assistant')
    const user = await say('hello')
    const target = await say('first reply', 'assistant')
    await say('Mira from the future')
    await storage.updateConversation(chat, { windowStartMessageId: user.id, windowStartOrder: user.order })
    stubTurns(() => toolTurn([{ id: 'c1', name: 'history_search', args: { query: 'Mira' } }]), () => textTurn('ok'))
    await generate(chat, { kind: 'reroll', messageId: target.id }, T)
    const m = (await storage.listMessages(chat)).find((x) => x.id === target.id)!
    const [step] = m.versions[m.activeVersion].content.filter((p): p is ToolPart => p.type === 'tool')
    expect(hits(step.result)).toEqual([old.id])
    expect(step.result).not.toContain('future')
  })

  it('a reroll past many later rows still finds its hit', async () => {
    const old = await say('Mira sailed at dawn')
    await say('a line', 'assistant')
    const user = await say('hello')
    const target = await say('first reply', 'assistant')
    for (let i = 0; i < 30; i++) await say('Mira Mira Mira')
    await storage.updateConversation(chat, { windowStartMessageId: user.id, windowStartOrder: user.order })
    stubTurns(() => toolTurn([{ id: 'c1', name: 'history_search', args: { query: 'Mira' } }]), () => textTurn('ok'))
    await generate(chat, { kind: 'reroll', messageId: target.id }, T)
    const m = (await storage.listMessages(chat)).find((x) => x.id === target.id)!
    const [step] = m.versions[m.activeVersion].content.filter((p): p is ToolPart => p.type === 'tool')
    expect(hits(step.result)).toEqual([old.id])
  })

  it('a digest in a reply adds to the totals of the chat', async () => {
    await windowed()
    const toolReply = toolTurn([{ id: 'c1', name: 'history_search', args: { query: 'Mira', digest: 'What?' } }])
    const f = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { stream: boolean; tools?: unknown[] }
      if (!body.stream) return small('A digest.', { prompt_tokens: 1000, completion_tokens: 0, cost: 0 })
      return f.mock.calls.length === 1 ? toolReply : textTurn('ok')
    })
    vi.stubGlobal('fetch', f)
    await sendUserMessage(chat, 'what about Mira', { reply: true, model: T })
    expect(f).toHaveBeenCalledTimes(3)
    // Two rounds at 5 each, and the digest.
    expect((await storage.getConversation(chat))!.totals.promptTokens).toBe(1010)
  })

  it('stop during a digest ends the reply', async () => {
    await windowed()
    const reached = Promise.withResolvers<void>()
    const toolReply = toolTurn([{ id: 'c1', name: 'history_search', args: { query: 'Mira', digest: 'What?' } }])
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(init.body as string) as { stream: boolean }
        if (body.stream) return toolReply
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
          reached.resolve()
        })
      }),
    )
    const { stop } = await import('../send')
    const sent = sendUserMessage(chat, 'what about Mira', { reply: true, model: T })
    await reached.promise
    stop(chat)
    await sent
    const last = (await storage.listMessages(chat)).at(-1)!
    expect(last.versions[last.activeVersion].status).toBe('stopped')
    expect((await steps())[0].status).toBe('stopped')
  })
})

describe('the ability', () => {
  const conv = async () => (await storage.getConversation(chat))!

  it('ships after notes, in a fixed order, and only reads', async () => {
    const c = await conv()
    const one = toolsFor(c, null, T)!
    expect(one.tools.map((t) => t.name)).toEqual(['notes_search', 'notes_read', 'notes_write', 'notes_edit', 'notes_delete', 'history_search', 'history_read'])
    expect(toolsFor(c, null, T)!.json).toBe(one.json)
    expect(readsOnly('history_search')).toBe(true)
    expect(readsOnly('history_read')).toBe(true)
    expect(writesNotes('history_search')).toBe(false)
    expect(historyAbility.traits.untrusted).toBeUndefined()
    expect(historyAbility.traits.outward).toBeUndefined()
  })

  it('is on by default, and a switch takes it out', async () => {
    const c = await conv()
    expect(enabledAbilities(c, null).map((a) => a.id)).toEqual(['notes', 'history', 'compaction'])
    const off = { ...c, abilities: { history: false } }
    expect(toolsFor(off, null, T)!.tools.map((t) => t.name)).not.toContain('history_search')
    expect(activeAbilities(off, null, T).map((a) => a.id)).toEqual(['notes', 'compaction'])
  })

  it('never reaches a plain chat or a model without tools', async () => {
    const c = await conv()
    expect(activeAbilities({ ...c, plain: true, abilities: { history: true } }, null, T)).toEqual([])
    expect(toolsFor({ ...c, plain: true }, null, T)).toBeNull()
    expect(activeAbilities(c, null, NO_TOOLS)).toEqual([])
    expect(toolsFor(c, null, NO_TOOLS)).toBeNull()
  })

  it('a plain chat sends no history tools and no instructions', async () => {
    await storage.updateConversation(chat, { plain: true })
    const f = stubTurns(() => textTurn('ok'))
    await sendUserMessage(chat, 'hi', { reply: true, model: T })
    expect(bodyOf(f, 0)).not.toHaveProperty('tools')
    expect(JSON.stringify(bodyOf(f, 0).messages)).not.toContain('history_')
  })

  it('the descriptions tell the tools from the notes tools, and say what the index needs', () => {
    const [search, read] = historyAbility.tools
    expect(search.description).toMatch(/old messages/i)
    expect(search.description).toMatch(/does not find saved notes/)
    expect(search.description).toMatch(/katu kadun kadulla/)
    expect(search.description).toMatch(/rare word first/)
    expect(search.description).toMatch(/first eight words/)
    expect(MAX_QUERY_WORDS).toBe(8)
    expect(read.description).toMatch(/does not read saved notes/)
    expect(JSON.stringify(historyAbility.tools)).not.toMatch(/\d/)
    const notesSearch = notesAbility.tools.find((t) => t.name === 'notes_search')!
    expect(notesSearch.description).toMatch(/not chat messages/)
  })

  it('the instructions say which of the two places to look in', () => {
    const text = historyAbility.instructions!
    expect(text).toContain('history_search')
    expect(text).toMatch(/Saved notes and old messages are two places/)
    expect(text).toMatch(/katu kadun kadulla/)
    expect(text).not.toMatch(/\d/)
  })

  it('names no notes tool, because a chat can have notes off', () => {
    expect(JSON.stringify(historyAbility.tools)).not.toContain('notes_')
    expect(historyAbility.instructions).not.toContain('notes_')
  })
})

describe('step words', () => {
  const step = (name: string, args: unknown, over: Partial<ToolPart> = {}): ToolPart => ({
    type: 'tool',
    callId: 'c',
    round: 0,
    model: 'm',
    name,
    args,
    result: '',
    status: 'done',
    ...over,
  })

  it('a search says what it found', () => {
    const found = step('history_search', { query: 'river' }, { result: 'Found 2 messages for "river".' })
    expect(describeStep(found)).toEqual({
      running: 'searching old messages…',
      done: 'found 2 old messages',
      past: "(Looked in old messages for 'river': found 2.)",
    })
    expect(describeStep({ ...found, result: 'Found 1 message.' }).done).toBe('found 1 old message')
    expect(describeStep({ ...found, result: 'Found 0 messages.' }).done).toBe('found no old messages')
    const wide = describeStep({ ...found, result: 'Found more than 40 messages for "river".' })
    expect(wide.done).toBe('found over 40 old messages')
    expect(wide.past).toContain('found over 40')
  })

  it('a read says how much it read', () => {
    const done = step('history_read', { ids: ['a'] }, { result: 'Read 2 messages.' })
    expect(describeStep(done)).toEqual({ running: 'reading old messages…', done: 'read 2 old messages', past: '(Read 2 old messages.)' })
    expect(describeStep({ ...done, result: 'Read 1 message.' }).done).toBe('read 1 old message')
  })

  it('a step that did not finish does not read as finished', () => {
    for (const name of ['history_search', 'history_read']) {
      const words = (over: Partial<ToolPart>) => describeStep(step(name, { query: 'x', ids: ['a'] }, over))
      expect(words({ status: 'error', result: 'Error: no.' }).done).toMatch(/^couldn't/)
      expect(words({ status: 'stopped' }).done).toMatch(/stopped/)
      expect(words({ status: 'running' }).done).toMatch(/not finished/)
    }
  })

  it('a long query stays short in the past line', () => {
    expect(describeStep(step('history_search', { query: 'x'.repeat(5000) }, { result: 'Found 1 message.' })).past.length).toBeLessThan(200)
  })

  it('a stripped result names the message ids and how to reopen them', () => {
    const result = `Found 2 messages for "river".\n  #n1 order 1 user: a\n> #a1 order 2 user: river\n> #a2 order 3 user: river\n`
    const pointer = pointerFor(step('history_search', { query: 'river' }, { result }))
    expect(pointer).toContain('a1, a2')
    expect(pointer).not.toContain('n1')
    expect(pointer).toContain('history_search reopens it')
    expect(pointerFor(step('history_read', { ids: ['a1'] }, { result: 'Read 1 message.\n\n> #a1 order 2 user:\nriver' }))).toContain('a1')
  })

  it('a later page of a read still names its ids', () => {
    const result = 'Read 1 message. Page 2 of 3.\n\nthe middle of a long message'
    expect(pointerFor(step('history_read', { ids: ['a1', 'a2'] }, { result }))).toContain('a1, a2')
    expect(pointerFor(step('history_read', { fromOrder: 3, toOrder: 5 }, { result: 'Read 3 old.' }))).not.toContain('undefined')
  })

  it('a pointer stays one short line', () => {
    const lines = Array.from({ length: 40 }, (_, i) => `> #${'id'.repeat(18)}${i} order ${i} user: x`).join('\n')
    expect(pointerFor(step('history_read', { ids: ['a'] }, { result: lines })).length).toBeLessThan(500)
  })
})
