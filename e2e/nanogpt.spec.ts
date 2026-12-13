import { expect, send, test } from './fixtures'

test('NanoGPT-only onboarding keeps chat traffic, credentials and background work on the chosen service', async ({ page, api }) => {
  const chats: { body: Record<string, unknown>; headers: Record<string, string> }[] = []
  await page.route('https://api.nano-gpt.com/api/v1/**', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }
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
