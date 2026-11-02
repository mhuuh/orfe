import { MODEL_A, expect, send, signIn, test, type Api, type ChatBody } from './fixtures'
import type { Page } from '@playwright/test'

/** Long messages for the open chat, through the dev server, and a window that fits the test. */
function fillChat(page: Page, count: number, limit = 20000): Promise<void> {
  return page.evaluate(
    async ({ count, limit }) => {
      const url = '/orfe/src/lib/storage.ts'
      const { newId, storage } = (await import(/* @vite-ignore */ url)) as typeof import('../src/lib/storage')
      const [chat] = await storage.listConversations()
      await storage.updateConversation(chat.id, { context: { mode: 'tokens', limit, trimTo: 0.7 } })
      for (let i = 0; i < count; i++) {
        const text = `Old message ${i} `.padEnd(2000, 'lorem ipsum ')
        await storage.appendMessage(chat.id, i % 2 === 0 ? 'user' : 'assistant', { id: newId(), content: [{ type: 'text', text }], status: 'done', createdAt: Date.now() })
      }
    },
    { count, limit },
  )
}

/** The chat's summary rows. A pass request is not enough to wait on: its row lands later. */
const rowCount = (page: Page): Promise<number> =>
  page.evaluate(async () => {
    const stored = '/orfe/src/lib/storage.ts'
    const compact = '/orfe/src/lib/compact/store.ts'
    const { storage } = (await import(/* @vite-ignore */ stored)) as typeof import('../src/lib/storage')
    const { summaries } = (await import(/* @vite-ignore */ compact)) as typeof import('../src/lib/compact/store')
    const [chat] = await storage.listConversations()
    return (await summaries.list(chat.id)).length
  })

/** An old chat: most of it left the window before compaction ran, and no row holds it. */
async function oldChat(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const url = '/orfe/src/lib/storage.ts'
    const { storage } = (await import(/* @vite-ignore */ url)) as typeof import('../src/lib/storage')
    const [chat] = await storage.listConversations()
    const messages = await storage.listMessages(chat.id)
    await storage.updateConversation(chat.id, { windowStartMessageId: messages[50].id, windowStartOrder: messages[50].order })
  })
}

/** Small-model calls answer with this status, or wait this long first. */
async function holdPasses(page: Page, how: { status?: number; waitMs?: number }): Promise<void> {
  await page.route('https://openrouter.ai/api/v1/chat/completions', async (route) => {
    const body = JSON.parse(route.request().postData() ?? '{}') as ChatBody
    if (body.stream !== false) return route.fallback()
    if (how.waitMs) await new Promise((resolve) => setTimeout(resolve, how.waitMs))
    if (how.status) return route.fulfill({ status: how.status, headers: { 'access-control-allow-origin': '*' }, body: '{}' })
    return route.fallback()
  })
}

/** Whether a waiting app update may reload the page now. */
const idle = (page: Page): Promise<boolean> =>
  page.evaluate(async () => {
    const url = '/orfe/src/lib/appUpdate.ts'
    return ((await import(/* @vite-ignore */ url)) as typeof import('../src/lib/appUpdate')).isIdle()
  })

/** An old chat with summaries, and their sheet open. */
async function openRows(page: Page, api: Api) {
  await signIn(page)
  await reply(page, api, 'Hello')
  await fillChat(page, 60)
  await oldChat(page)
  const settings = await openChat(page)
  await settings.getByRole('button', { name: 'Summarise', exact: true }).click()
  // The run is over when neither its Stop nor the tap is left, so the rows hold still.
  await expect(settings.getByRole('button', { name: /^\d+ summar/ })).toBeVisible()
  await expect(settings.getByRole('button', { name: 'Stop' })).toHaveCount(0)
  await expect(settings.getByRole('button', { name: 'Summarise', exact: true })).toHaveCount(0)
  await settings.getByRole('button', { name: /^\d+ summar/ }).click()
  return { settings, sheet: page.getByRole('dialog', { name: 'Summaries' }) }
}

const system = (b: ChatBody): string => String(b.messages[0].content)

async function reply(page: Page, api: Api, text: string): Promise<void> {
  const before = api.chats.length
  await send(page, text)
  await expect.poll(() => api.chats.length).toBe(before + 1)
  await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0)
}

async function openChat(page: Page) {
  await page.locator('header button[aria-haspopup="dialog"]').click()
  return page.getByRole('dialog', { name: 'Chat' })
}

test('a long chat trims, shows a summary, and the next request carries the block', async ({ page, api }) => {
  await signIn(page)
  await reply(page, api, 'Hello')
  // The mock's usage takes the token ratio to its floor of 0.5, so a window counts half.
  await fillChat(page, 50)

  // Over 60% of the limit: a pass runs after the reply, and the block waits for the trim.
  await reply(page, api, 'Carry on')
  await expect.poll(() => rowCount(page)).toBeGreaterThan(0)
  expect(system(api.chats.at(-1)!)).not.toContain('Summaries of earlier messages')
  expect(api.passes[0].model).toBe('google/gemini-3.1-flash-lite')

  await fillChat(page, 40)
  await reply(page, api, 'And now it trims')
  const trimmed = api.chats.at(-1)!
  expect(system(trimmed)).toContain('Summaries of earlier messages')
  expect(system(trimmed)).toContain('Summary of part 1')

  // The block holds still on a warm turn.
  await reply(page, api, 'One more')
  expect(system(api.chats.at(-1)!)).toBe(system(trimmed))

  const settings = await openChat(page)
  await expect(settings.getByRole('switch', { name: 'Compaction' })).toBeChecked()
  await settings.getByRole('button', { name: /^\d+ summar/ }).click()
  const sheet = page.getByRole('dialog', { name: 'Summaries' })
  await expect(sheet.getByText(/^Summary of part/).first()).toBeVisible()
  await expect(sheet.getByText(/^Messages 1 to/)).toBeVisible()

  await sheet.getByRole('button', { name: /^Edit/ }).first().click()
  await sheet.getByRole('textbox').fill('Mira keeps the brass key.')
  await sheet.getByRole('button', { name: 'Save' }).click()
  await expect(sheet.getByText('Mira keeps the brass key.')).toBeVisible()
  await expect(sheet.getByText(/your edit/)).toBeVisible()
})

test('Summary model picks a model for this chat, and Summarise earlier messages uses it', async ({ page, api }) => {
  await signIn(page)
  await reply(page, api, 'Hello')
  await fillChat(page, 60)
  await oldChat(page)

  const settings = await openChat(page)
  await settings.getByRole('button', { name: /^Summary model/ }).click()
  const picker = page.getByRole('dialog', { name: 'Summary model' })
  await picker.getByRole('searchbox').fill('sonnet')
  await picker.getByRole('button', { name: /Sonnet/ }).first().click()
  await expect(settings.getByRole('button', { name: /^Summary model.*Sonnet/ })).toBeVisible()

  await expect(settings.getByText(/of the trimmed history/)).toBeVisible()
  await settings.getByRole('button', { name: 'Summarise', exact: true }).click()
  await expect.poll(() => api.passes.length).toBeGreaterThan(1)
  await expect(settings.getByRole('button', { name: /^\d+ summar/ })).toBeVisible()
  await expect(settings.getByText(/of the trimmed history/)).toHaveCount(0)
  expect(api.passes[0].model).toBe(MODEL_A)
})

test('Stop stays while a tap runs after Compaction is switched off', async ({ page, api }) => {
  await signIn(page)
  await reply(page, api, 'Hello')
  await fillChat(page, 60)
  await oldChat(page)
  await holdPasses(page, { waitMs: 1500 })
  const settings = await openChat(page)
  await settings.getByRole('button', { name: 'Summarise', exact: true }).click()
  await expect(settings.getByRole('button', { name: 'Stop' })).toBeVisible()
  await settings.getByRole('switch', { name: 'Compaction' }).click()
  await expect(settings.getByRole('button', { name: 'Stop' })).toBeVisible()
  await settings.getByRole('button', { name: 'Stop' }).click()
  await expect(settings.getByRole('button', { name: 'Stop' })).toHaveCount(0)
  await expect(settings.getByRole('button', { name: /^Summary model/ })).toHaveCount(0)
})

test('a part that keeps failing is named in one line', async ({ page, api }) => {
  await signIn(page)
  await reply(page, api, 'Hello')
  await fillChat(page, 60)
  await oldChat(page)
  await holdPasses(page, { status: 500 })
  const settings = await openChat(page)
  for (let i = 0; i < 3; i++) await settings.getByRole('button', { name: 'Summarise', exact: true }).click()
  await expect(settings.getByText('1 part could not be summarised. The next try comes after a pause.')).toBeVisible()
})

test('off, the group says nothing about summaries that will never come', async ({ page, api }) => {
  await signIn(page)
  await reply(page, api, 'Hello')
  const settings = await openChat(page)
  await expect(settings.getByText('None yet. They start near the first trim.')).toBeVisible()
  await settings.getByRole('switch', { name: 'Compaction' }).click()
  await expect(settings.getByText('None yet. They start near the first trim.')).toHaveCount(0)
  await settings.getByRole('switch', { name: 'Compaction' }).click()
  await settings.getByRole('switch', { name: 'Plain chat' }).click()
  await expect(settings.getByText('None yet. They start near the first trim.')).toHaveCount(0)
})

test('a merge while he types keeps his words on screen, and the field fits them', async ({ page, api }) => {
  await signIn(page)
  await reply(page, api, 'Hello')
  await fillChat(page, 60)
  await oldChat(page)
  const settings = await openChat(page)
  await settings.getByRole('button', { name: 'Summarise', exact: true }).click()
  await settings.getByRole('button', { name: /^\d+ summar/ }).click()
  const sheet = page.getByRole('dialog', { name: 'Summaries' })
  await sheet.getByRole('button', { name: /^Edit/ }).first().click()
  const field = sheet.getByRole('textbox')
  const long = Array.from({ length: 60 }, (_, i) => `Line ${i} of a long careful fix.`).join('\n')
  await field.fill(long)
  const fits = await field.evaluate((el) => el.scrollHeight <= el.clientHeight + 1)
  expect(fits).toBe(true)

  await page.evaluate(async () => {
    const stored = '/orfe/src/lib/storage.ts'
    const compact = '/orfe/src/lib/compact/store.ts'
    const { newId, storage } = (await import(/* @vite-ignore */ stored)) as typeof import('../src/lib/storage')
    const { summaries } = (await import(/* @vite-ignore */ compact)) as typeof import('../src/lib/compact/store')
    const [chat] = await storage.listConversations()
    await summaries.change(chat.id, (_messages, rows) => ({
      remove: rows.map((r) => r.id),
      put: [{ ...rows[0], id: newId(), level: 1, fromOrder: 1, toOrder: 50, text: 'Merged chapter.' }],
    }))
  })
  await expect(sheet.getByRole('alert')).toContainText('merged while you typed')
  await expect(sheet.getByRole('alert')).toBeInViewport()
  await expect(field).toHaveValue(long)
  await expect(sheet.getByText('Merged chapter.')).toBeVisible()
  await expect(sheet.getByRole('button', { name: 'Save' })).toHaveCount(0)
  await sheet.getByRole('button', { name: 'Discard' }).click()
  await expect(sheet.getByRole('textbox')).toHaveCount(0)
  await expect(sheet.getByRole('alert')).toHaveCount(0)
})

test('Done keeps an edit', async ({ page, api }) => {
  await signIn(page)
  await reply(page, api, 'Hello')
  await fillChat(page, 60)
  await oldChat(page)
  const settings = await openChat(page)
  await settings.getByRole('button', { name: 'Summarise', exact: true }).click()
  await settings.getByRole('button', { name: /^\d+ summar/ }).click()
  const sheet = page.getByRole('dialog', { name: 'Summaries' })
  await sheet.getByRole('button', { name: /^Edit/ }).first().click()
  await sheet.getByRole('textbox').fill('Kept by Done.')
  await sheet.getByRole('button', { name: 'Close' }).click()
  await expect(sheet).toHaveCount(0)
  await settings.getByRole('button', { name: /^\d+ summar/ }).click()
  await expect(page.getByRole('dialog', { name: 'Summaries' }).getByText('Kept by Done.')).toBeVisible()
})

test('while a draft is open, no other row can take it, and Edit comes back after', async ({ page, api }) => {
  const { sheet } = await openRows(page, api)
  const edits = sheet.getByRole('button', { name: /^Edit/ })
  const rows = await edits.count()
  expect(rows).toBeGreaterThan(1)

  await edits.first().click()
  await sheet.getByRole('textbox').fill('My unsaved words.')
  await expect(edits).toHaveCount(0)
  await expect(sheet.getByRole('textbox')).toHaveValue('My unsaved words.')

  await sheet.getByRole('button', { name: 'Cancel' }).click()
  await expect(edits).toHaveCount(rows)

  await edits.last().click()
  await sheet.getByRole('textbox').fill('Saved words.')
  await sheet.getByRole('button', { name: 'Save' }).click()
  await expect(edits).toHaveCount(rows)
  await expect(sheet.getByText('Saved words.')).toBeVisible()
})

test('the gate holds while a draft is open, and Back saves it and lets go', async ({ page, api }) => {
  const { settings, sheet } = await openRows(page, api)
  await sheet.getByRole('button', { name: /^Edit/ }).first().click()
  await sheet.getByRole('textbox').fill('Kept by Back.')
  await expect.poll(() => idle(page)).toBe(false)
  await page.goBack()
  await expect(sheet).toHaveCount(0)
  await expect.poll(() => idle(page)).toBe(true)
  await settings.getByRole('button', { name: /^\d+ summar/ }).click()
  await expect(page.getByRole('dialog', { name: 'Summaries' }).getByText('Kept by Back.')).toBeVisible()
})

test('a draft that a merge took stays through a close, under the gate, until Discard', async ({ page, api }) => {
  const { settings, sheet } = await openRows(page, api)
  await sheet.getByRole('button', { name: /^Edit/ }).first().click()
  await sheet.getByRole('textbox').fill('Words with no row.')
  await page.evaluate(async () => {
    const stored = '/orfe/src/lib/storage.ts'
    const compact = '/orfe/src/lib/compact/store.ts'
    const { newId, storage } = (await import(/* @vite-ignore */ stored)) as typeof import('../src/lib/storage')
    const { summaries } = (await import(/* @vite-ignore */ compact)) as typeof import('../src/lib/compact/store')
    const [chat] = await storage.listConversations()
    await summaries.change(chat.id, (_messages, rows) => ({
      remove: rows.map((r) => r.id),
      put: [{ ...rows[0], id: newId(), level: 1, fromOrder: 1, toOrder: 50, text: 'Merged chapter.' }],
    }))
  })
  await expect(sheet.getByRole('alert')).toBeVisible()
  await sheet.getByRole('button', { name: 'Close' }).click()
  await expect(sheet).toHaveCount(0)
  await page.waitForTimeout(300)
  expect(await idle(page)).toBe(false)

  await settings.getByRole('button', { name: /^\d+ summar/ }).click()
  const again = page.getByRole('dialog', { name: 'Summaries' })
  await expect(again.getByRole('textbox')).toHaveValue('Words with no row.')
  await expect(again.getByRole('alert')).toBeVisible()
  await again.getByRole('button', { name: 'Discard' }).click()
  await expect(again.getByRole('textbox')).toHaveCount(0)
  await expect.poll(() => idle(page)).toBe(true)
})

