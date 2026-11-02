import { MODEL_A, expect, send, signIn, test, type ChatBody } from './fixtures'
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

const system = (b: ChatBody): string => String(b.messages[0].content)
const replies = (chats: ChatBody[]) => chats.filter((b) => b.stream)
const passes = (chats: ChatBody[]) => chats.filter((b) => !b.stream)

async function reply(page: Page, api: { chats: ChatBody[] }, text: string): Promise<void> {
  const before = replies(api.chats).length
  await send(page, text)
  await expect.poll(() => replies(api.chats).length).toBe(before + 1)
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
  await expect.poll(() => passes(api.chats).length).toBeGreaterThan(0)
  expect(system(replies(api.chats).at(-1)!)).not.toContain('Summaries of earlier messages')
  expect(passes(api.chats)[0].model).toBe('google/gemini-3.1-flash-lite')

  await fillChat(page, 40)
  await reply(page, api, 'And now it trims')
  const trimmed = replies(api.chats).at(-1)!
  expect(system(trimmed)).toContain('Summaries of earlier messages')
  expect(system(trimmed)).toContain('Summary of part 1')

  // The block holds still on a warm turn.
  await reply(page, api, 'One more')
  expect(system(replies(api.chats).at(-1)!)).toBe(system(trimmed))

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
  // A window start with no summaries: history from before compaction began.
  await page.evaluate(async () => {
    const url = '/orfe/src/lib/storage.ts'
    const { storage } = (await import(/* @vite-ignore */ url)) as typeof import('../src/lib/storage')
    const [chat] = await storage.listConversations()
    const messages = await storage.listMessages(chat.id)
    await storage.updateConversation(chat.id, { windowStartMessageId: messages[50].id, windowStartOrder: messages[50].order })
  })

  const settings = await openChat(page)
  await settings.getByRole('button', { name: /^Summary model/ }).click()
  const picker = page.getByRole('dialog', { name: 'Summary model' })
  await picker.getByRole('searchbox').fill('sonnet')
  await picker.getByRole('button', { name: /Sonnet/ }).first().click()
  await expect(settings.getByRole('button', { name: /^Summary model.*Sonnet/ })).toBeVisible()

  await expect(settings.getByText(/of the trimmed history/)).toBeVisible()
  await settings.getByRole('button', { name: 'Summarise', exact: true }).click()
  await expect.poll(() => passes(api.chats).length).toBeGreaterThan(1)
  await expect(settings.getByRole('button', { name: /^\d+ summar/ })).toBeVisible()
  await expect(settings.getByText(/of the trimmed history/)).toHaveCount(0)
  expect(passes(api.chats)[0].model).toBe(MODEL_A)
})
