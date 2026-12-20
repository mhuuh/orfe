import { afterEach, describe, expect, it, vi } from 'vitest'
import { completeOnce } from './smallModel'
import { storage } from './storage'

const req = { model: 's/small', system: 'Be brief.', prompt: 'Say hi.', maxTokens: 300, key: 'secret', signal: new AbortController().signal }

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const answer = (content: string | null, finish = 'stop', usage: unknown = { prompt_tokens: 7, completion_tokens: 3, cost: 0.001 }) => ({
  choices: [{ message: { content }, finish_reason: finish }],
  usage,
})

afterEach(() => vi.unstubAllGlobals())

describe('completeOnce', () => {
  it('returns the text and the usage, and asks for no stream', async () => {
    const f = vi.fn(async () => json(answer('hi')))
    vi.stubGlobal('fetch', f)
    const out = await completeOnce(req)
    expect(out).toMatchObject({ text: 'hi', usage: { promptTokens: 7, completionTokens: 3, cost: 0.001 } })

    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions')
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer secret')
    const body = JSON.parse(init.body as string) as Record<string, unknown>
    expect(body).toMatchObject({
      model: 's/small',
      stream: false,
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Say hi.' },
      ],
    })
    expect(body).toHaveProperty('max_tokens', 300)
    expect(body).not.toHaveProperty('tools')
    expect(init.body).not.toContain('secret')
  })

  it('follows the NanoGPT masking switch in Settings', async () => {
    const f = vi.fn(async () => json(answer('hi')))
    vi.stubGlobal('fetch', f)
    const header = async () => {
      await completeOnce({ ...req, model: 'nanogpt:s/small' })
      const [, init] = f.mock.calls.at(-1) as unknown as [string, RequestInit]
      return new Headers(init.headers).get('redaction')
    }
    await storage.setSettings({ nanoRedaction: false })
    expect(await header()).toBe('off')
    await storage.setSettings({ nanoRedaction: true })
    expect(await header()).toBe('tinfoil')
    await storage.setSettings({ nanoRedaction: false })
  })

  it('completeOnce reports an error instead of throwing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: { code: 429, message: 'Slow down' } }, 429)))
    expect(await completeOnce(req)).toEqual({ error: 'Slow down' })

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    expect(await completeOnce(req)).toEqual({ error: 'Failed to fetch' })

    vi.stubGlobal('fetch', vi.fn(async () => json({ error: { message: 'Provider fell over' } })))
    expect(await completeOnce(req)).toEqual({ error: 'Provider fell over' })
  })

  it('a stop is an error too, and nothing goes out', async () => {
    const f = vi.fn(async (_url: string, init: RequestInit) => {
      if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      return json(answer('hi'))
    })
    vi.stubGlobal('fetch', f)
    const stop = new AbortController()
    stop.abort()
    const out = await completeOnce({ ...req, signal: stop.signal })
    expect(out).toHaveProperty('error')
    expect(out).not.toHaveProperty('text')
  })

  it('a stop while waiting ends the call', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))),
      ),
    )
    const stop = new AbortController()
    const out = completeOnce({ ...req, signal: stop.signal })
    stop.abort()
    expect(await out).toHaveProperty('error')
  })

  it('a 200 with no text is an error, and its usage still counts', async () => {
    for (const empty of ['', '  \n', null]) {
      vi.stubGlobal('fetch', vi.fn(async () => json(answer(empty))))
      expect(await completeOnce(req)).toMatchObject({ error: expect.stringMatching(/empty/i), usage: { promptTokens: 7 } })
    }
    vi.stubGlobal('fetch', vi.fn(async () => json({ choices: [] })))
    const out = await completeOnce(req)
    expect(out).toHaveProperty('error')
    expect(out).not.toHaveProperty('usage')
  })

  it('a content filter is an error, with or without text', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(answer('', 'content_filter', { prompt_tokens: 0, completion_tokens: 0 }))))
    expect(await completeOnce(req)).toHaveProperty('error')
    vi.stubGlobal('fetch', vi.fn(async () => json(answer('half an ans', 'content_filter'))))
    const out = await completeOnce(req)
    expect(out).toHaveProperty('error')
    expect(out).toMatchObject({ usage: { promptTokens: 7 } })
  })

  it("finish_reason 'error' is an error, with or without text", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(answer('a cut-off ans', 'error'))))
    const out = await completeOnce(req)
    expect(out).toHaveProperty('error')
    expect(out).toMatchObject({ usage: { promptTokens: 7 } })
    expect(out).not.toHaveProperty('text')
  })

  it('a reply cut at the length limit still counts as text', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(answer('cut off her', 'length'))))
    expect(await completeOnce(req)).toMatchObject({ text: 'cut off her' })
  })

  it('a reply with no usage counts as zero', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }] })))
    expect(await completeOnce(req)).toMatchObject({ text: 'hi', usage: { promptTokens: 0, cost: 0 } })
  })
})
