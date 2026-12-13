import { expect, send, test } from './fixtures'

test('live NanoGPT accepts the browser preflight and returns a readable authentication error', async ({ page }) => {
  test.skip(process.env.ORFE_LIVE_NANOGPT !== '1', 'Opt-in network check; uses no real key and cannot run a paid generation.')
  await page.goto('')
  const events = await page.evaluate(async () => {
    const modulePath = '/orfe/src/lib/openrouter.ts'
    const { streamChat } = await import(modulePath)
    const out = []
    for await (const event of streamChat({
      model: 'nanogpt:z-ai/glm-5.3', messages: [{ role: 'user', content: 'Public connectivity check.' }],
      sessionId: 'not-sent', stream: false,
    }, 'orfe-connectivity-check-invalid', new AbortController().signal)) out.push(event)
    return out
  })
  expect(events).toHaveLength(1)
  expect(events[0].type).toBe('error')
  expect([401, 403]).toContain(events[0].code)
  expect(events[0].kind).not.toBe('network')
})

test('NanoGPT-only onboarding keeps chat traffic, credentials and background work on the chosen service', async ({ page, api }) => {
  const chats: { body: Record<string, unknown>; headers: Record<string, string> }[] = []
  await page.route('https://api.nano-gpt.com/api/v1/**', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    // Match the live NanoGPT preflight instead of hiding unsupported browser headers with '*'.
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'Authorization, Content-Type, redaction', 'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS' }
    const json = (body: unknown) => route.fulfill({ contentType: 'application/json', headers, body: JSON.stringify(body) })
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
    if (path.endsWith('/api-keys/current')) return json({ id: 1 })
    if (path.endsWith('/models')) return json({ data: [{ id: 'z-ai/glm-5.3', name: 'GLM 5.3', context_length: 128000, pricing: { prompt: 0.3, completion: 2 }, capabilities: { tool_calling: true } }] })
    if (path.endsWith('/chat/completions')) {
      chats.push({ body: request.postDataJSON() as Record<string, unknown>, headers: request.headers() })
      const chunks = [
        { choices: [{ delta: { content: 'NanoGPT test reply' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.0001, currency: 'USD' } },
      ]
      return route.fulfill({ headers: { ...headers, 'content-type': 'text/event-stream' }, body: chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n' })
    }
    return route.fulfill({ status: 404 })
  })
  await page.goto('')
  await page.getByLabel('Service', { exact: true }).selectOption('nanogpt')
  await page.getByLabel('NanoGPT key', { exact: true }).fill('nano-test-only')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByLabel('Message', { exact: true })).toBeVisible()
  await send(page, 'A fictional private test')
  await expect(page.getByText('NanoGPT test reply', { exact: true })).toBeVisible()
  expect(chats).toHaveLength(1)
  expect(chats[0].headers.authorization).toBe('Bearer nano-test-only')
  expect(chats[0].headers.redaction).toBe('tinfoil')
  expect(chats[0].headers['x-nanogpt-api-key-masking']).toBeUndefined()
  expect(chats[0].headers.referer).toBeUndefined()
  expect(chats[0].body.model).toBe('z-ai/glm-5.3')
  expect(chats[0].body.provider).toEqual({ zdr: true })
  expect(chats[0].body).not.toHaveProperty('session_id')
  expect(chats[0].body).not.toHaveProperty('tools')
  expect(JSON.stringify(chats[0].body)).not.toContain('notes index')
  expect(api.chats).toHaveLength(0)
  expect(api.passes).toHaveLength(0)
  await page.reload()
  await expect(page.getByText('NanoGPT test reply', { exact: true })).toBeVisible()
})
