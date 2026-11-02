import { TOOLCALL, expect, send, signIn, test, type Api, type ChatBody, type SentNote } from './fixtures'
import type { Locator, Page } from '@playwright/test'
import type { Result, Writer } from '../src/lib/notes/store'

const harbour = JSON.stringify({ path: 'chat/harbour', description: 'The harbour', body: 'Boats at dawn.' })

/** The model writes the harbour note. */
async function modelWrites(page: Page): Promise<void> {
  await send(page, `${TOOLCALL}:notes_write:${harbour}`)
  await expect(page.getByText(/^Reply 2 /)).toBeVisible()
}

async function openVault(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'Open menu' }).click()
  await page.getByRole('tab', { name: 'Vault' }).click()
  return page.getByRole('dialog', { name: 'Vault' })
}

async function openNote(page: Page, vault: Locator, name: RegExp | string): Promise<Locator> {
  await vault.getByRole('button', { name }).click()
  return page.getByRole('dialog', { name: 'Note' })
}

/** Whether a waiting app update may reload the page now. */
const idle = (page: Page): Promise<boolean> =>
  page.evaluate(async () => {
    const url = '/orfe/src/lib/appUpdate.ts'
    return ((await import(/* @vite-ignore */ url)) as typeof import('../src/lib/appUpdate')).isIdle()
  })

const thisChat = (vault: Locator) => vault.getByRole('region', { name: /^This chat/ })

/** As a model, on the only note: replaces its words, deletes it, or tries to clear its protection. Runs in the page, through the dev server. */
function asModel(page: Page, call: 'rewrite' | 'remove' | 'unprotect'): Promise<Result> {
  return page.evaluate(async (call) => {
    const url = '/orfe/src/lib/notes/store.ts'
    const { notes, refOf } = (await import(/* @vite-ignore */ url)) as typeof import('../src/lib/notes/store')
    const [note] = await notes.all()
    const model: Writer = { writer: 'openai/gpt-6', messageId: null, callId: null }
    if (call === 'unprotect') return notes.setProtected(note.id, false, model)
    if (call === 'remove') return notes.remove(refOf(note), model)
    return notes.write(refOf(note), { body: 'Boats at noon.', description: note.description, expectedVersion: note.version }, model)
  }, call)
}

test('a note written by a model shows in the vault under this chat', async ({ page }) => {
  await signIn(page)
  await modelWrites(page)
  const vault = await openVault(page)
  await expect(thisChat(vault).getByRole('button', { name: /^Harbour/ })).toBeVisible()
  await expect(thisChat(vault).getByText('The harbour')).toBeVisible()
  await expect(thisChat(vault).getByText('1 note', { exact: true })).toBeVisible()
  await expect(vault.getByRole('region', { name: 'Shared' }).getByRole('button')).toHaveCount(0)

  const note = await openNote(page, vault, /^Harbour/)
  await expect(note.getByRole('heading', { name: 'Harbour' })).toBeVisible()
  await expect(note.getByText('chat', { exact: true })).toBeVisible()
  await expect(note.getByText('claude-sonnet-5.5 · version 1')).toBeVisible()
  await expect(note.getByText('Boats at dawn.')).toHaveCSS('font-family', /Newsreader/)
})

test('editing a note adds a revision by you', async ({ page }) => {
  await signIn(page)
  await modelWrites(page)
  const note = await openNote(page, await openVault(page), /^Harbour/)

  await note.getByRole('button', { name: 'Edit' }).click()
  await note.getByLabel('Note text').fill('Boats at dusk.')
  await note.getByRole('button', { name: 'Save' }).click()
  await expect(note.getByText('Boats at dusk.')).toBeVisible()
  await expect(note.getByText('you · version 2')).toBeVisible()

  await note.getByRole('button', { name: 'History' }).click()
  await expect(note.getByRole('listitem').filter({ hasText: 'Version 2' })).toContainText('you · edited')
  await expect(note.getByRole('listitem').filter({ hasText: 'Version 1' })).toContainText('claude-sonnet-5.5 · created')
  await note.getByRole('button', { name: 'Restore version 1' }).click()
  await expect(note.getByText('Boats at dawn.')).toBeVisible()
  await expect(note.getByText('you · version 3')).toBeVisible()
})

test('protecting a note blocks a model edit, and only you can unprotect', async ({ page, api }) => {
  await signIn(page)
  await modelWrites(page)
  const vault = await openVault(page)
  let note = await openNote(page, vault, /^Harbour/)

  await note.getByRole('button', { name: 'Protect' }).click()
  await expect(note.getByText('Models can read, move and tag this note. Only you can change the words.')).toBeVisible()
  await note.getByRole('button', { name: 'Back' }).click()
  await expect(thisChat(vault).getByRole('img', { name: 'Protected' })).toBeVisible()
  await vault.getByRole('button', { name: 'Close' }).click()

  const edit = JSON.stringify({ path: 'chat/harbour', expected_version: 2, old_text: 'dawn', new_text: 'dusk' })
  await send(page, `${TOOLCALL}:notes_edit:${edit}`)
  await expect(page.getByText(/^Reply 4 /)).toBeVisible()
  expect(JSON.stringify(api.chats.at(-1)?.messages.at(-1))).toContain('This note is protected.')

  expect(await asModel(page, 'unprotect')).toMatchObject({ refused: expect.stringContaining('Only Mikael can clear protection') })

  await page.getByRole('button', { name: 'Open menu' }).click()
  note = await openNote(page, page.getByRole('dialog', { name: 'Vault' }), /^Harbour/)
  await expect(note.getByText('Boats at dawn.')).toBeVisible()

  // Mikael can still change the words.
  await note.getByRole('button', { name: 'Edit' }).click()
  await note.getByLabel('Note text').fill('Boats at dusk.')
  await note.getByRole('button', { name: 'Save' }).click()
  await expect(note.getByText('Boats at dusk.')).toBeVisible()

  // Clearing asks once. Keep leaves it on.
  const chip = note.getByRole('button', { name: 'Protected' })
  await chip.click()
  await note.getByRole('button', { name: 'Keep' }).click()
  await expect(chip).toHaveAttribute('aria-pressed', 'true')
  await chip.click()
  await note.getByRole('button', { name: 'Clear' }).click()
  await expect(note.getByRole('button', { name: 'Protect', exact: true })).toHaveAttribute('aria-pressed', 'false')
  await expect(note.getByText('Models can read, move and tag this note.')).toHaveCount(0)
})

test('Back with unsaved edits asks first', async ({ page }) => {
  await signIn(page)
  await modelWrites(page)
  const vault = await openVault(page)
  const note = await openNote(page, vault, /^Harbour/)
  await note.getByRole('button', { name: 'Edit' }).click()

  // No edits yet: Back goes to the note and asks nothing.
  await page.goBack()
  await expect(note.getByLabel('Note text')).toHaveCount(0)
  await note.getByRole('button', { name: 'Edit' }).click()

  const text = note.getByLabel('Note text')
  await text.fill('Half a thought')
  await page.goBack()
  await expect(note.getByText('Unsaved changes')).toBeVisible()
  await note.getByRole('button', { name: 'Keep editing' }).click()
  await expect(text).toHaveValue('Half a thought')

  // The next Back asks again, and so do Escape and the back arrow.
  await page.goBack()
  await expect(note.getByText('Unsaved changes')).toBeVisible()
  await note.getByRole('button', { name: 'Keep editing' }).click()
  await page.keyboard.press('Escape')
  await expect(note.getByText('Unsaved changes')).toBeVisible()
  await note.getByRole('button', { name: 'Keep editing' }).click()
  await note.getByRole('button', { name: 'Back' }).click()
  await note.getByRole('button', { name: 'Discard' }).click()
  await expect(note.getByText('Boats at dawn.')).toBeVisible()

  await page.goBack()
  await expect(page.getByRole('dialog', { name: 'Note' })).toHaveCount(0)
  await expect(vault).toBeVisible()
})

test('a model write during an edit keeps your text and asks', async ({ page }) => {
  await signIn(page)
  await modelWrites(page)
  const note = await openNote(page, await openVault(page), /^Harbour/)
  await note.getByRole('button', { name: 'Edit' }).click()
  await note.getByLabel('Note text').fill('My long thought')

  await asModel(page, 'rewrite')
  await note.getByRole('button', { name: 'Save' }).click()
  await expect(note.getByRole('alert')).toContainText('This note changed while you edited. Your text is still here.')
  await expect(note.getByLabel('Note text')).toHaveValue('My long thought')

  await note.getByRole('button', { name: 'Save mine' }).click()
  await expect(note.getByText('My long thought')).toBeVisible()
  await expect(note.getByText('you · version 3')).toBeVisible()
  await note.getByRole('button', { name: 'History' }).click()
  await expect(note.getByRole('listitem').filter({ hasText: 'Version 2' })).toContainText('gpt-6')
})

test('a note deleted during an edit keeps your text and can come back with it', async ({ page }) => {
  await signIn(page)
  await modelWrites(page)
  const note = await openNote(page, await openVault(page), /^Harbour/)
  await note.getByRole('button', { name: 'Edit' }).click()
  await note.getByLabel('Note text').fill('My long thought')

  await asModel(page, 'remove')
  await note.getByRole('button', { name: 'Save' }).click()
  await expect(note.getByRole('alert')).toContainText('This note went to Trash while you edited. Your text is still here.')
  await expect(note.getByLabel('Note text')).toHaveValue('My long thought')

  await note.getByRole('button', { name: 'Save mine' }).click()
  await expect(note.getByText('My long thought')).toBeVisible()
  await expect(note.getByText('This note is in Trash.')).toHaveCount(0)
  await expect(note.getByRole('button', { name: 'Edit' })).toBeVisible()
})

test('a note in Trash opens to read, and Restore brings it back', async ({ page }) => {
  await signIn(page)
  await modelWrites(page)
  await send(page, `${TOOLCALL}:notes_delete:{"path":"chat/harbour"}`)
  await expect(page.getByText(/^Reply 4 /)).toBeVisible()

  const vault = await openVault(page)
  await vault.getByRole('button', { name: /^Trash/ }).click()
  const note = await openNote(page, vault, /^Harbour/)
  await expect(note.getByText('This note is in Trash.')).toBeVisible()
  await expect(note.getByText('Boats at dawn.')).toBeVisible()
  await expect(note.getByRole('button', { name: 'Edit' })).toHaveCount(0)

  await note.getByRole('button', { name: 'History' }).click()
  await expect(note.getByRole('listitem').filter({ hasText: 'Version 2' })).toContainText('deleted')
  await expect(note.getByRole('button', { name: /^Restore version/ })).toHaveCount(0)
  await note.getByRole('button', { name: 'Back' }).click()

  await note.getByRole('button', { name: 'Restore' }).click()
  await expect(note.getByText('This note is in Trash.')).toHaveCount(0)
  await expect(note.getByRole('button', { name: 'Edit' })).toBeVisible()
})

test('search finds a note by its body', async ({ page }) => {
  await signIn(page)
  await modelWrites(page)
  const vault = await openVault(page)
  const search = vault.getByLabel('Search notes')

  await search.fill('dawn')
  await expect(vault.getByRole('button', { name: /^Harbour/ })).toContainText('Boats at dawn.')
  await expect(thisChat(vault)).toHaveCount(0)

  await search.fill('winter')
  await expect(vault.getByText('No notes found')).toBeVisible()

  await search.fill('')
  await expect(thisChat(vault)).toBeVisible()
})

test('Trash restores a deleted note', async ({ page }) => {
  await signIn(page)
  await modelWrites(page)
  await send(page, `${TOOLCALL}:notes_delete:{"path":"chat/harbour"}`)
  await expect(page.getByText(/^Reply 4 /)).toBeVisible()

  const vault = await openVault(page)
  await expect(thisChat(vault).getByRole('button', { name: /^Harbour/ })).toHaveCount(0)

  const trash = vault.getByRole('region', { name: 'Trash' })
  await trash.getByRole('button', { name: /^Trash/ }).click()
  await trash.getByRole('button', { name: 'Restore Harbour' }).click()
  await expect(thisChat(vault).getByRole('button', { name: /^Harbour/ })).toBeVisible()
  await expect(trash.getByRole('button', { name: /^Harbour/ })).toHaveCount(0)
})

test('you can delete a note, and Undo brings it back', async ({ page }) => {
  await signIn(page)
  await modelWrites(page)
  const vault = await openVault(page)
  const note = await openNote(page, vault, /^Harbour/)
  await note.getByRole('button', { name: 'More' }).click()
  await note.getByRole('button', { name: 'Delete' }).click()
  // The toast lasts 6 s. One wait for both, so two in a row can't use it up before the tap.
  await Promise.all([
    expect(page.getByRole('dialog', { name: 'Note' })).toHaveCount(0),
    expect(thisChat(vault).getByRole('button', { name: /^Harbour/ })).toHaveCount(0),
  ])
  await page.getByRole('button', { name: 'Undo' }).click()
  await expect(thisChat(vault).getByRole('button', { name: /^Harbour/ })).toBeVisible()
})

test('Move takes a shared note to this chat, and a taken path says why', async ({ page }) => {
  await signIn(page)
  const shared = JSON.stringify({ path: 'shared/lists/insects', description: 'Bugs', body: 'Moths.' })
  await send(page, `${TOOLCALL}:notes_write:${shared}`)
  await expect(page.getByText(/^Reply 2 /)).toBeVisible()
  await send(page, `${TOOLCALL}:notes_write:${harbour}`)
  await expect(page.getByText(/^Reply 4 /)).toBeVisible()

  const vault = await openVault(page)
  const note = await openNote(page, vault, /^Lists, insects/)
  await expect(note.getByText('shared / lists')).toBeVisible()
  await note.getByRole('button', { name: 'Move' }).click()
  const field = note.getByLabel('New path')
  await expect(field).toHaveValue('shared/lists/insects')

  await field.fill('chat/harbour')
  await note.getByRole('button', { name: 'Move note' }).click()
  await expect(note.getByRole('alert')).toContainText('That path belongs to chat/harbour.')

  await field.fill('chat/insects')
  await note.getByRole('button', { name: 'Move note' }).click()
  await expect(note.getByText('chat', { exact: true })).toBeVisible()
  await expect(field).toHaveCount(0)
  await note.getByRole('button', { name: 'Back' }).click()
  await expect(thisChat(vault).getByRole('button', { name: /^Insects/ })).toBeVisible()
})

test('other chats sit in a row, and notes of a deleted chat stay reachable', async ({ page }) => {
  await signIn(page)
  await modelWrites(page)
  await page.getByRole('button', { name: 'Open menu' }).click()
  await page.getByRole('button', { name: 'New chat', exact: true }).click()

  const vault = await openVault(page)
  await expect(thisChat(vault).getByRole('button')).toHaveCount(0)
  const others = vault.getByRole('region', { name: 'Other chats' })
  await others.getByRole('button', { name: /1 note/ }).click()
  await expect(others.getByRole('button', { name: /^Harbour/ })).toBeVisible()

  // The chat goes. Its note waits in Trash, and a restore puts it on a shelf with no chat.
  await page.getByRole('tab', { name: 'Chats' }).click()
  // The new chat sits first, so the chat that holds the note is second.
  const chat = page.getByRole('dialog', { name: 'Chats' }).getByRole('button', { name: /^New chat \d/ }).nth(1)
  await chat.click({ button: 'right' })
  await page.getByRole('button', { name: 'Delete' }).click()
  await page.getByRole('tab', { name: 'Vault' }).click()

  const trash = vault.getByRole('region', { name: 'Trash' })
  await trash.getByRole('button', { name: /^Trash/ }).click()
  await expect(trash.getByRole('button', { name: /^Harbour/ })).toContainText('From a deleted chat')
  await trash.getByRole('button', { name: 'Restore Harbour' }).click()
  await others.getByRole('button', { name: /^No chat/ }).click()
  await expect(others.getByRole('button', { name: /^Harbour/ })).toBeVisible()
})

test('a link in a note opens that note', async ({ page }) => {
  await signIn(page)
  await modelWrites(page)
  const linking = JSON.stringify({ path: 'shared/plot-threads', description: 'Threads', body: 'See [[chat/harbour]] and [[chat/nowhere]].' })
  await send(page, `${TOOLCALL}:notes_write:${linking}`)
  await expect(page.getByText(/^Reply 4 /)).toBeVisible()

  const note = await openNote(page, await openVault(page), /^Plot threads/)
  await note.getByRole('button', { name: 'Nowhere' }).click()
  await expect(page.getByText('There is no note at that path.')).toBeVisible()
  await note.getByRole('button', { name: 'Harbour' }).click()
  await expect(note.getByRole('heading', { name: 'Harbour' })).toBeVisible()
  await expect(note.getByText('Boats at dawn.')).toBeVisible()
})

test('a change to a note makes a backup due, with no chat or prompt changed', async ({ page }) => {
  await signIn(page)
  await page.evaluate(async () => {
    const [notesUrl, storageUrl] = ['/orfe/src/lib/notes/store.ts', '/orfe/src/lib/storage.ts']
    const { notes, YOU } = (await import(/* @vite-ignore */ notesUrl)) as typeof import('../src/lib/notes/store')
    const { db, storage } = (await import(/* @vite-ignore */ storageUrl)) as typeof import('../src/lib/storage')
    const day = 86_400_000
    await storage.setSettings({ lastBackupAt: Date.now() - 15 * day })
    await db.conversations.toCollection().modify({ updatedAt: Date.now() - 20 * day })
    await notes.write({ path: 'shared/new', conversationId: 'shared' }, { body: 'x', description: 'x', isNew: true }, YOU)
  })
  await page.getByRole('button', { name: 'Open menu' }).click()
  await expect(page.getByText('Back up your data. It has been over 14 days.')).toBeVisible()
})

test('the end of a reply wakes the tidy run, once', async ({ page, api }) => {
  await signIn(page)
  const broken = JSON.stringify({ path: 'shared/plot-threads', description: 'Threads', body: 'See [[shared/nowhere]].' })
  await send(page, `${TOOLCALL}:notes_write:${broken}`)
  await expect(page.getByText(/^Reply 2 /)).toBeVisible()

  await expect.poll(() => api.passes.length).toBe(1)
  expect(JSON.stringify(api.passes[0].messages)).toContain('You tidy a personal vault')

  // That model reply is no JSON, so nothing changed, and the day's run is spent.
  await send(page, 'Hello again')
  await expect(page.getByText(/^Reply 3 /)).toBeVisible()
  expect(api.passes).toHaveLength(1)
})

test('a note body is sanitised', async ({ page, api }) => {
  api.payload = true
  await signIn(page)
  const bad = JSON.stringify({ path: 'chat/bad', description: 'Bad', body: 'Hi <img src=x onerror="window.pwned=1"><script>window.pwned=1</script>' })
  await send(page, `${TOOLCALL}:notes_write:${bad}`)
  await expect(page.getByText(/^Reply 2 /)).toBeVisible()
  const note = await openNote(page, await openVault(page), /^Bad/)
  await expect(note.getByText('Hi', { exact: true })).toBeVisible()
  await expect(note.locator('img, script')).toHaveCount(0)
  expect(await page.evaluate(() => 'pwned' in window)).toBe(false)
})

test('an unsaved note edit holds back an app update', async ({ page }) => {
  await signIn(page)
  await modelWrites(page)
  const note = await openNote(page, await openVault(page), /^Harbour/)
  await note.getByRole('button', { name: 'Edit' }).click()
  expect(await idle(page)).toBe(true)

  const text = note.getByLabel('Note text')
  await text.fill('Half a thought')
  await expect.poll(() => idle(page)).toBe(false)
  // Back on the old words: nothing to lose.
  await text.fill('Boats at dawn.')
  await expect.poll(() => idle(page)).toBe(true)

  // An emptied body or a new description is an edit too.
  await text.fill('')
  await expect.poll(() => idle(page)).toBe(false)
  await text.fill('Boats at dawn.')
  await note.getByLabel('Note description').fill('A new line')
  await expect.poll(() => idle(page)).toBe(false)

  await page.goBack()
  await note.getByRole('button', { name: 'Discard' }).click()
  await expect.poll(() => idle(page)).toBe(true)

  await note.getByRole('button', { name: 'Edit' }).click()
  await text.fill('Saved words')
  await expect.poll(() => idle(page)).toBe(false)
  await note.getByRole('button', { name: 'Save' }).click()
  await expect(note.getByText('Saved words')).toBeVisible()
  await expect.poll(() => idle(page)).toBe(true)
})

test('a long shelf stops at the cap, and Show all shows the rest', async ({ page }) => {
  await signIn(page)
  await page.evaluate(async () => {
    const url = '/orfe/src/lib/notes/store.ts'
    const { notes, YOU } = (await import(/* @vite-ignore */ url)) as typeof import('../src/lib/notes/store')
    for (let i = 0; i < 105; i++) {
      await notes.write({ path: `shared/n${i}x`, conversationId: 'shared' }, { body: 'x', description: 'x', isNew: true }, YOU)
    }
  })
  const vault = await openVault(page)
  const shelf = vault.getByRole('region', { name: 'Shared' })
  await expect(shelf.getByText('105 notes')).toBeVisible()
  await expect(shelf.getByRole('button', { name: /^N\d+x/ })).toHaveCount(100)
  await shelf.getByRole('button', { name: /^Show all/ }).click()
  await expect(shelf.getByRole('button', { name: /^N\d+x/ })).toHaveCount(105)
  await expect(shelf.getByRole('button', { name: /^Show all/ })).toHaveCount(0)
})

test('a protected note asks once before it is deleted', async ({ page }) => {
  await signIn(page)
  await modelWrites(page)
  const vault = await openVault(page)
  const note = await openNote(page, vault, /^Harbour/)
  await note.getByRole('button', { name: 'Protect' }).click()
  await note.getByRole('button', { name: 'More' }).click()

  await note.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(note.getByText('Delete this protected note? It goes to Trash.')).toBeVisible()
  await note.getByRole('button', { name: 'Keep' }).click()
  await expect(note.getByRole('button', { name: 'Edit' })).toBeVisible()
  await expect(note.getByText('Delete this protected note?')).toHaveCount(0)

  await note.getByRole('button', { name: 'Delete', exact: true }).click()
  await note.getByRole('button', { name: 'Delete note' }).click()
  await expect(page.getByRole('dialog', { name: 'Note' })).toHaveCount(0)
  await expect(thisChat(vault).getByRole('button', { name: /^Harbour/ })).toHaveCount(0)
})

test('an open panel closes when the note goes to Trash', async ({ page }) => {
  await signIn(page)
  await modelWrites(page)
  const note = await openNote(page, await openVault(page), /^Harbour/)
  await note.getByRole('button', { name: 'Move' }).click()
  await expect(note.getByLabel('New path')).toBeVisible()
  await asModel(page, 'remove')
  await expect(note.getByText('This note is in Trash.')).toBeVisible()
  await expect(note.getByLabel('New path')).toHaveCount(0)
})

test('the small marks in the note head have 44 px hit areas', async ({ page }) => {
  await signIn(page)
  await modelWrites(page)
  const note = await openNote(page, await openVault(page), /^Harbour/)
  for (const name of ['Back', 'More']) {
    const [width, height] = await note.getByRole('button', { name }).evaluate((el) => {
      const after = getComputedStyle(el, '::after')
      return [parseFloat(after.width), parseFloat(after.height)]
    })
    expect(width).toBeGreaterThanOrEqual(44)
    expect(height).toBeGreaterThanOrEqual(44)
  }
})

test('search waits for a pause, and a query scans the notes once', async ({ page }) => {
  await signIn(page)
  await modelWrites(page)
  const vault = await openVault(page)
  await page.evaluate(async () => {
    const url = '/orfe/src/lib/notes/store.ts'
    const { notes } = (await import(/* @vite-ignore */ url)) as typeof import('../src/lib/notes/store')
    const calls = { all: 0, search: 0 }
    const { all, search } = notes
    notes.all = () => (calls.all++, all())
    notes.search = (...args) => (calls.search++, search(...args))
    Object.assign(window, { calls })
  })
  const search = vault.getByLabel('Search notes')
  await search.pressSequentially('dawn', { delay: 30 })
  await expect(vault.getByRole('button', { name: /^Harbour/ })).toContainText('Boats at dawn.')
  const calls = await page.evaluate(() => (window as unknown as { calls: { all: number; search: number } }).calls)
  expect(calls).toEqual({ all: 0, search: 1 })
})

const idOf = (sent: SentNote[], path: string): string => {
  const found = sent.find((n) => n.path === path)
  if (!found) throw new Error(`${path} was not sent`)
  return found.id
}

/** The model writes one note, and the reply numbered `reply` ends. */
async function modelWritesNote(page: Page, reply: number, note: Record<string, unknown>): Promise<void> {
  await send(page, `${TOOLCALL}:notes_write:${JSON.stringify(note)}`)
  await expect(page.getByText(new RegExp(`^Reply ${reply} `))).toBeVisible()
}

/** Two notes on near-identical paths that share a line. The second write wakes a tidy run, which answers with `api.tidy`. */
async function nearCopies(page: Page, api: Api): Promise<void> {
  await signIn(page)
  await modelWritesNote(page, 2, { path: 'shared/harbour', description: 'The harbour', tags: ['town'], body: 'Boats at dawn.\n\nGulls.' })
  await modelWritesNote(page, 4, { path: 'shared/harbours', description: 'Port life', tags: ['sea'], new: true, body: 'Gulls.\n\nNets.' })
  await expect.poll(() => api.passes.length).toBe(1)
}

const mergeThem = (sent: SentNote[], extra: Record<string, unknown> = {}) => [
  {
    type: 'merge',
    ids: [idOf(sent, 'shared/harbour'), idOf(sent, 'shared/harbours')],
    path: 'shared/harbour',
    body: 'Boats at dawn.\n\nGulls.\n\nNets.',
    reason: 'Both describe the same place.',
    ...extra,
  },
]

const reviewRow = (vault: Locator) => vault.getByRole('button', { name: /to review/ })

async function openReview(page: Page, vault: Locator): Promise<Locator> {
  await reviewRow(vault).click()
  return page.getByRole('dialog', { name: 'To review' })
}

const sharedShelf = (vault: Locator) => vault.getByRole('region', { name: 'Shared' })

test('a merge proposal applies, and History holds both originals', async ({ page, api }) => {
  api.tidy = (sent) => mergeThem(sent)
  await nearCopies(page, api)
  const vault = await openVault(page)
  await expect(reviewRow(vault)).toHaveText(/1 to review/)
  const review = await openReview(page, vault)

  await expect(review.getByText('Merge two notes?')).toBeVisible()
  await expect(review.getByText(/"Harbour" and "Harbours"\. Both describe the same place\./)).toBeVisible()
  await review.getByRole('button', { name: 'See diff' }).click()
  await expect(review.getByText('Stays at lines 1 to 3')).toBeVisible()
  await expect(review.getByText('Moves to lines 3 to 5')).toBeVisible()
  await expect(review.getByText('1 line stands once, with a note above:')).toBeVisible()

  await review.getByRole('button', { name: 'Merge', exact: true }).click()
  await expect(page.getByText('Merged into Harbour. History holds the originals.')).toBeVisible()
  await expect(review.getByText('Nothing to review.')).toBeVisible()
  await review.getByRole('button', { name: 'Back' }).click()
  await expect(reviewRow(vault)).toHaveCount(0)

  await expect(sharedShelf(vault).getByRole('button', { name: /^Harbours/ })).toHaveCount(0)
  await vault.getByRole('button', { name: /^Trash/ }).click()
  await expect(vault.getByRole('region', { name: 'Trash' }).getByRole('button', { name: /^Harbours/ })).toBeVisible()

  const note = await openNote(page, sharedShelf(vault), /^Harbour/)
  await expect(note.getByText('Nets.')).toBeVisible()
  await note.getByRole('button', { name: 'History' }).click()
  await expect(note.getByRole('listitem').filter({ hasText: 'Version 2' })).toContainText('from Harbours')
  await note.getByRole('button', { name: 'Restore version 2' }).click()
  await expect(note.getByText('Gulls.')).toBeVisible()
  await expect(note.getByText('Boats at dawn.')).toHaveCount(0)

  await note.getByRole('button', { name: 'History' }).click()
  await note.getByRole('button', { name: 'Restore version 1' }).click()
  await expect(note.getByText('Boats at dawn.')).toBeVisible()
  await expect(note.getByText('Nets.')).toHaveCount(0)
})

test('Keep both removes the proposal and changes nothing', async ({ page, api }) => {
  api.tidy = (sent) => mergeThem(sent)
  await nearCopies(page, api)
  const vault = await openVault(page)
  const review = await openReview(page, vault)
  await review.getByRole('button', { name: 'Keep both' }).click()
  await expect(review.getByText('Nothing to review.')).toBeVisible()
  await review.getByRole('button', { name: 'Back' }).click()
  await expect(reviewRow(vault)).toHaveCount(0)

  await expect(sharedShelf(vault).getByText('2 notes')).toBeVisible()
  await expect(vault.getByRole('button', { name: /^Trash/ })).toBeDisabled()
  const note = await openNote(page, sharedShelf(vault), /^Harbours/)
  await expect(note.getByText('Boats at dawn.')).toHaveCount(0)
  await expect(note.getByText('version 1')).toBeVisible()
})

test('the tidied toast undoes the whole run', async ({ page, api }) => {
  api.tidy = (sent) => [
    { type: 'move', id: idOf(sent, 'shared/harbours'), path: 'shared/port' },
    { type: 'tag', id: idOf(sent, 'shared/harbour'), tags: ['place'] },
  ]
  await nearCopies(page, api)
  await expect(page.getByText('Tidied 2 notes')).toBeVisible()
  await page.getByRole('button', { name: 'Undo' }).click()
  await expect(page.getByText('Put back 2 notes.')).toBeVisible()

  const vault = await openVault(page)
  await expect(sharedShelf(vault).getByRole('button', { name: /^Harbours/ })).toBeVisible()
  await expect(sharedShelf(vault).getByRole('button', { name: /^Port/ })).toHaveCount(0)
})

test('the tidied toast shows once for a run, and the undo waits in To review', async ({ page, api }) => {
  api.tidy = (sent) => [
    { type: 'move', id: idOf(sent, 'shared/harbours'), path: 'shared/port' },
    { type: 'delete', ids: [idOf(sent, 'shared/harbour')], reason: 'Says little.' },
  ]
  await nearCopies(page, api)
  await expect(page.getByText('Tidied 1 note')).toBeVisible()

  await page.reload()
  await expect(page.getByLabel('Message')).toBeVisible()
  const vault = await openVault(page)
  const review = await openReview(page, vault)
  await expect(review.getByText('Done on their own, with undo: 1 note.')).toBeVisible()
  await expect(page.getByText('Tidied 1 note')).toHaveCount(0)

  await review.getByRole('button', { name: 'Undo the tidy run' }).click()
  await expect(page.getByText('Put back 1 note.')).toBeVisible()
  await expect(review.getByText('Done on their own')).toHaveCount(0)
  await review.getByRole('button', { name: 'Back' }).click()
  await expect(sharedShelf(vault).getByRole('button', { name: /^Harbours/ })).toBeVisible()
})

test('the review row hides when the list is empty', async ({ page, api }) => {
  await signIn(page)
  await modelWrites(page)
  let vault = await openVault(page)
  await expect(reviewRow(vault)).toHaveCount(0)
  await vault.getByRole('button', { name: 'Close' }).click()

  api.tidy = (sent) => [{ type: 'delete', ids: [idOf(sent, 'shared/old-outline')], reason: 'A copy.' }]
  await modelWritesNote(page, 4, { path: 'shared/old-outline', description: 'Old', body: 'Act one.' })
  await modelWritesNote(page, 6, { path: 'shared/old-outlines', description: 'Plot', new: true, body: 'Intro.\nAct one.' })
  await expect.poll(() => api.passes.length).toBe(1)

  vault = await openVault(page)
  await expect(reviewRow(vault)).toHaveText(/1 to review/)
  await vault.getByLabel('Search notes').fill('act')
  await expect(reviewRow(vault)).toHaveCount(0)
  await vault.getByLabel('Search notes').fill('')

  const review = await openReview(page, vault)
  await expect(review.getByText('Delete a note?')).toBeVisible()
  await expect(review.getByText('Held whole in "Old outlines".')).toBeVisible()
  await review.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(review.getByText('Nothing to review.')).toBeVisible()

  // Undo brings the note back from Trash, and the proposal stays gone.
  await page.getByRole('button', { name: 'Undo' }).click()
  await review.getByRole('button', { name: 'Back' }).click()
  await expect(sharedShelf(vault).getByRole('button', { name: /^Old outline/ })).toHaveCount(2)
  await expect(reviewRow(vault)).toHaveCount(0)
})

test('the tidying switch stops runs', async ({ page }) => {
  await signIn(page)
  const calls: ChatBody[] = []
  // Holds the tidy call, so the switch finds a run under way.
  await page.route('https://openrouter.ai/api/v1/chat/completions', async (route) => {
    const body = route.request().postDataJSON() as ChatBody | null
    if (body?.stream !== false) return route.fallback()
    calls.push(body)
  })
  const toggle = async () => {
    await page.getByRole('button', { name: 'Open menu' }).click()
    await page.getByRole('button', { name: 'Settings' }).click()
    const settings = page.getByRole('dialog', { name: 'Settings' })
    await settings.getByRole('switch', { name: 'Tidying' }).click()
    await settings.getByRole('button', { name: 'Close' }).click()
    await expect(settings).toHaveCount(0)
  }

  await toggle()
  await modelWritesNote(page, 2, { path: 'shared/plot', description: 'Plot', body: 'See [[shared/nowhere]].' })
  await send(page, 'Hello')
  await expect(page.getByText(/^Reply 3 /)).toBeVisible()
  expect(calls).toHaveLength(0)

  await toggle()
  await send(page, 'Hello again')
  await expect(page.getByText(/^Reply 4 /)).toBeVisible()
  await expect.poll(() => calls.length).toBe(1)

  const stopped = page.waitForEvent('requestfailed', (r) => r.url().endsWith('/chat/completions'))
  await toggle()
  await stopped
})

test('settings pick the tidy model and show the vault usage', async ({ page, api }) => {
  api.tidy = () => []
  await nearCopies(page, api)
  await page.getByRole('button', { name: 'Open menu' }).click()
  await page.getByRole('button', { name: 'Settings' }).click()
  const settings = page.getByRole('dialog', { name: 'Settings' })
  await expect(settings.getByText('Vault usage $0.0001 · 10 in · 5 out')).toBeVisible()
  await expect(settings.getByText(/^Last run .*: Nothing to change\.$/)).toBeVisible()
  await settings.getByRole('button', { name: 'Change tidy model' }).click()
  await page.getByRole('dialog', { name: 'Tidy model' }).getByRole('button', { name: /^OpenAI: GPT-6/ }).click()
  await expect(settings.getByText('openai/gpt-6')).toBeVisible()
})

test('a card shows model text as plain text, and the merged text is sanitised', async ({ page, api }) => {
  const bad = '<img src=x onerror="window.pwned=1">'
  api.payload = true
  api.tidy = (sent) => mergeThem(sent, { body: `Boats at dawn.\n\nGulls.\n\n${bad}`, reason: `<b>Bold</b> ${bad}`, path: 'shared/<b>x' })
  await signIn(page)
  await modelWritesNote(page, 2, { path: 'shared/harbour', description: 'The harbour', body: 'Boats at dawn.\n\nGulls.' })
  await modelWritesNote(page, 4, { path: 'shared/harbours', description: 'Port', new: true, body: `Gulls.\n\n${bad}` })
  await expect.poll(() => api.passes.length).toBe(1)

  const review = await openReview(page, await openVault(page))
  await expect(review.getByText(`<b>Bold</b> ${bad}`)).toBeVisible()
  await expect(review.getByText('Goes to shared/<b>x')).toBeVisible()
  await expect(review.locator('b')).toHaveCount(0)
  await review.getByRole('button', { name: 'See diff' }).click()
  await expect(review.getByText('Boats at dawn.')).toBeVisible()
  await expect(review.locator('img, script')).toHaveCount(0)
  expect(await page.evaluate(() => 'pwned' in window)).toBe(false)
})

test('a card made stale by a later edit refuses in plain words and leaves', async ({ page, api }) => {
  api.tidy = (sent) => mergeThem(sent)
  await nearCopies(page, api)
  await send(page, `${TOOLCALL}:notes_edit:${JSON.stringify({ path: 'shared/harbour', expected_version: 1, old_text: 'dawn', new_text: 'dusk' })}`)
  await expect(page.getByText(/^Reply 6 /)).toBeVisible()

  const vault = await openVault(page)
  const review = await openReview(page, vault)
  await review.getByRole('button', { name: 'See diff' }).click()
  await expect(review.getByText('These notes changed. This merge can no longer apply.')).toBeVisible()
  await review.getByRole('button', { name: 'Merge', exact: true }).click()
  await expect(page.getByText('This one changed. A note has new text.')).toBeVisible()
  await expect(review.getByText('Nothing to review.')).toBeVisible()
  await review.getByRole('button', { name: 'Back' }).click()
  await expect(sharedShelf(vault).getByText('2 notes')).toBeVisible()
})

test('a card with long lines fits a phone with no sideways scroll', async ({ page, api }) => {
  const long = 'x'.repeat(400)
  api.tidy = (sent) => mergeThem(sent, { body: `Boats at dawn.\n\nGulls.\n\n${long}`, reason: long, path: `shared/${'y'.repeat(150)}` })
  await signIn(page)
  await modelWritesNote(page, 2, { path: 'shared/harbour', description: 'The harbour', body: 'Boats at dawn.\n\nGulls.' })
  await modelWritesNote(page, 4, { path: 'shared/harbours', description: 'Port', new: true, body: `Gulls.\n\n${long}` })
  await expect.poll(() => api.passes.length).toBe(1)

  const review = await openReview(page, await openVault(page))
  await review.getByRole('button', { name: 'See diff' }).click()
  await expect(review.getByText('Merged note', { exact: true })).toBeVisible()
  const sizes = await review.evaluate((el) => [...el.querySelectorAll<HTMLElement>('*')].filter((n) => n.scrollWidth > window.innerWidth).map((n) => n.className))
  expect(sizes).toEqual([])
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})
