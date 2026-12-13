import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { backupDue, exportBackup, importBackup } from './backup'
import { fallbackModelInfo } from './catalog'
import { summaries } from './compact/store'
import { notes, YOU } from './notes/store'
import { searchIndex } from './search/termIndex'
import { generate, isGenerating, stop, undoReplyWrites } from './send'
import { db, storage } from './storage'
import type { ToolPart } from './types'

const DAY = 86_400_000

beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()))
})

async function seed() {
  await storage.setSettings({ key: 'sk-or-secret-123', nanoKey: 'nano-secret-123', streaming: false })
  const chat = await storage.createConversation({ title: 'Hello' })
  await storage.savePrompt({ name: 'P', parentId: null, text: 'be brief' })
  await storage.setCache('models', { big: true })
  return chat
}

describe('backup', () => {
  it('round-trips every table and leaves the key out', async () => {
    const chat = await seed()
    const before = {
      conversations: await db.conversations.toArray(),
      prompts: await db.prompts.toArray(),
    }
    const file = await exportBackup()
    const text = await file.text()
    expect(text).not.toContain('sk-or-secret-123')
    expect(text).not.toContain('nano-secret-123')
    expect(text).not.toContain('"models"') // cache is skipped

    await Promise.all(db.tables.map((t) => t.clear()))
    await storage.setSettings({ key: 'sk-or-other', nanoKey: 'nano-other' })
    await importBackup(file, 'replace')

    expect(await db.conversations.toArray()).toEqual(before.conversations)
    expect(await db.prompts.toArray()).toEqual(before.prompts)
    expect((await storage.getConversation(chat.id))?.title).toBe('Hello')
    const s = await storage.getSettings()
    expect(s.streaming).toBe(false)
    expect(s.key).toBe('sk-or-other')
    expect(s.nanoKey).toBe('nano-other')
    expect(await storage.getCache('models')).toBeUndefined()
  })

  it('a Replace round trip gives back every store, filled by real calls', async () => {
    await storage.setSettings({ key: 'sk-or-secret-123', vaultUsage: { ...(await storage.getSettings()).vaultUsage, cost: 0.5 } })
    await storage.savePrompt({ name: 'P', parentId: null, text: 'be brief' })
    const chat = await storage.createConversation({ title: 'Walk' })
    await storage.appendMessage(chat.id, 'user', { id: 'v1', content: [{ type: 'text', text: 'kirjoita Mira satamaan' }], status: 'done', createdAt: 1 })
    const part: ToolPart = { type: 'tool', callId: 'call_1', round: 0, model: 'a/m', name: 'notes_write', args: { path: 'chat/mira' }, result: 'Wrote it.', status: 'done' }
    const reply = await storage.appendMessage(chat.id, 'assistant', { id: 'v2', content: [part, { type: 'text', text: 'Tallensin.' }], status: 'done', createdAt: 1, model: 'a/m' })
    const written = await notes.write({ path: 'chat/mira', conversationId: chat.id }, { body: 'Mira on satamassa', description: 'Mira' }, { writer: 'a/m', messageId: reply.id, callId: 'call_1' })
    await notes.write({ path: 'shared/poem', conversationId: chat.id }, { body: 'runo', description: 'poem', protected: true }, YOU)
    const noteId = 'ok' in written ? written.ok.id : ''
    await summaries.restore([{ id: 's1', conversationId: chat.id, level: 0, fromOrder: 1, toOrder: 2, sourceHash: 'h', text: 'Mira saapui.', model: 'g', stale: false, editedByYou: true }])
    await storage.updateConversation(chat.id, { summaryBlock: 'block', notesIndex: 'index', summaryFrom: 0 })
    await db.proposals.add({ id: 'p1', kind: 'delete', noteIds: [noteId], reason: 'r', createdAt: 1 })

    const stores = db.tables.filter((t) => !['cache', 'searchDocs', 'settings'].includes(t.name))
    const dump = async () => Object.fromEntries(await Promise.all(stores.map(async (t) => [t.name, await t.toArray()])))
    const before = await dump()
    for (const [name, rows] of Object.entries(before)) expect(rows, name).not.toHaveLength(0)

    const file = await exportBackup()
    expect(await file.text()).not.toContain('sk-or-secret-123')
    await Promise.all(db.tables.map((t) => t.clear()))
    await storage.setSettings({ key: 'sk-or-other' })
    await importBackup(file, 'replace')

    expect(await dump()).toEqual(before)
    const s = await storage.getSettings()
    expect(s.key).toBe('sk-or-other')
    expect(s.vaultUsage.cost).toBe(0.5)
    await vi.waitFor(async () => expect((await searchIndex.search(chat.id, 'satamaan', 5)).length).toBeGreaterThan(0))
    // The links between the stores still hold: the write can still be undone from its reply.
    expect((await undoReplyWrites(reply.id, (await db.messages.get(reply.id))!.versions)).undone).toEqual(['call_1'])
  })

  it('reads every table at one moment, so a write can not land between two of them', async () => {
    const chat = await storage.createConversation({ title: 'A' })
    const running = exportBackup()
    await db.transaction('rw', db.conversations, db.messages, async () => {
      await db.conversations.put({ ...chat, id: 'late' })
      await db.messages.put({ id: 'late-m', conversationId: 'late', order: 1, role: 'user', versions: [], activeVersion: 0, pinned: false, createdAt: 1 })
    })
    const { tables } = JSON.parse(await (await running).text()) as { tables: Record<string, { id: string }[]> }
    const has = (name: string, id: string) => tables[name].some((r) => r.id === id)
    expect(has('messages', 'late-m')).toBe(has('conversations', 'late'))
  })

  it('merge keeps rows that are not in the file', async () => {
    const a = await storage.createConversation({ title: 'A' })
    const file = await exportBackup()
    const b = await storage.createConversation({ title: 'B' })
    const res = await importBackup(file, 'merge')
    expect(res.added).toBe(0)
    expect(await storage.getConversation(a.id)).toBeTruthy()
    expect(await storage.getConversation(b.id)).toBeTruthy()
  })

  it('merge counts rows that are new to the phone', async () => {
    const a = await storage.createConversation({ title: 'A' })
    const file = await exportBackup()
    await storage.deleteConversation(a.id)
    expect((await importBackup(file, 'merge')).added).toBe(1)
  })

  describe('merge against newer rows on the phone', () => {
    const edit = (newText: string, expectedVersion: number) =>
      notes.edit({ path: 'shared/poem', conversationId: 'x' }, { newText, expectedVersion }, YOU)

    async function poem() {
      const r = await notes.write({ path: 'shared/poem', conversationId: 'x' }, { body: 'line one', description: 'd' }, YOU)
      if (!('ok' in r)) throw new Error(r.refused)
      return r.ok
    }

    it('keeps a newer message: a reroll has no other copy', async () => {
      const chat = await storage.createConversation({ title: 'A' })
      const old = { id: 'v1', content: [{ type: 'text' as const, text: 'old' }], status: 'done' as const, createdAt: 1 }
      const m = await storage.appendMessage(chat.id, 'assistant', old)
      const file = await exportBackup()
      const newer = { ...old, id: 'v2', content: [{ type: 'text' as const, text: 'new' }] }
      await storage.mutateMessage(m.id, (x) => ({ ...x, versions: [...x.versions, newer], activeVersion: 1 }))
      const before = await db.messages.get(m.id)

      await importBackup(file, 'merge')

      expect(await db.messages.get(m.id)).toEqual(before)
    })

    it('keeps a newer note, the whole revision chain and the protected flag', async () => {
      const n = await poem()
      const file = await exportBackup()
      await edit('line two, added later', n.version)
      await notes.setProtected(n.id, true, YOU)
      const note = await notes.get(n.id)
      const revs = await notes.revisions(n.id)

      await importBackup(file, 'merge')

      expect(await notes.get(n.id)).toEqual(note)
      expect(note?.protected).toBe(true)
      expect(note?.body).toContain('line two, added later')
      expect(await notes.revisions(n.id)).toEqual(revs)
      expect(new Set(revs.map((r) => r.version)).size).toBe(revs.length)
    })

    it('keeps newer chat fields', async () => {
      const chat = await storage.createConversation({ title: 'Old title' })
      const file = await exportBackup()
      await storage.updateConversation(chat.id, { title: 'New title' })
      await importBackup(file, 'merge')
      expect((await storage.getConversation(chat.id))?.title).toBe('New title')
    })

    it('brings back a chat that was deleted on the phone, and leaves the others alone', async () => {
      const gone = await storage.createConversation({ title: 'Gone' })
      const kept = await storage.createConversation({ title: 'Kept' })
      await storage.appendMessage(gone.id, 'user', { id: 'v', content: [{ type: 'text', text: 'hi' }], status: 'done', createdAt: 1 })
      const file = await exportBackup()
      await storage.deleteConversation(gone.id)
      await storage.updateConversation(kept.id, { title: 'Kept, later' })

      const { added } = await importBackup(file, 'merge')

      expect(added).toBe(2) // the chat and its message
      expect((await storage.getConversation(gone.id))?.title).toBe('Gone')
      expect(await storage.listMessages(gone.id)).toHaveLength(1)
      expect((await storage.getConversation(kept.id))?.title).toBe('Kept, later')
    })

    it('counts what it wrote and nothing else', async () => {
      const n = await poem()
      const chat = await storage.createConversation({ title: 'A' })
      const file = await exportBackup()
      await edit('more', n.version)
      await storage.updateConversation(chat.id, { title: 'B' })
      expect((await importBackup(file, 'merge')).added).toBe(0)
    })
  })

  it('replace removes rows that are not in the file', async () => {
    const a = await storage.createConversation({ title: 'A' })
    const file = await exportBackup()
    const b = await storage.createConversation({ title: 'B' })
    await importBackup(file, 'replace')
    expect(await storage.getConversation(a.id)).toBeTruthy()
    expect(await storage.getConversation(b.id)).toBeUndefined()
  })

  it('rejects a file that is not an ORFE backup', async () => {
    const a = await storage.createConversation({ title: 'A' })
    const empty = '{"format":"orfe-backup","version":1,"tables":{}}'
    const unknown = '{"format":"orfe-backup","version":1,"tables":{"nope":[{"id":"x"}]}}'
    for (const bad of ['not json', '{"hello":1}', '{"format":"orfe-backup","version":1}', empty, unknown]) {
      await expect(importBackup(new Blob([bad]), 'replace')).rejects.toThrow()
    }
    expect(await storage.getConversation(a.id)).toBeTruthy()
  })

  it('replace leaves a table alone when the file does not have it', async () => {
    const chat = await storage.createConversation({ title: 'Mine' })
    await storage.savePrompt({ name: 'P', parentId: null, text: 'x' })
    const file = new Blob([
      JSON.stringify({ format: 'orfe-backup', version: 1, exportedAt: 1, tables: { prompts: [] } }),
    ])
    await importBackup(file, 'replace')
    expect(await db.prompts.count()).toBe(0) // in the file, so replaced
    expect(await storage.getConversation(chat.id)).toBeTruthy() // not in the file, so kept
  })

  it('restores a backup from an older schema', async () => {
    const old = {
      id: 'old1',
      title: 'Old',
      createdAt: 1,
      updatedAt: 1,
      sessionId: 's',
      systemPromptRef: null,
      capabilityNote: true,
      windowStartMessageId: null,
      nextModel: 'm',
      nextEffort: null,
      totals: {},
    }
    const file = new Blob([
      JSON.stringify({ format: 'orfe-backup', version: 1, exportedAt: 1, tables: { conversations: [old] } }),
    ])
    await importBackup(file, 'merge')
    const c = await storage.getConversation('old1')
    expect(c?.context).toBeNull()
    expect(c?.tokenRatio).toBe(1)
  })

  it('keeps proposals in the file, and a file from before them leaves them alone', async () => {
    const row = { id: 'p1', kind: 'delete' as const, noteIds: ['n1'], reason: 'r', createdAt: 1 }
    await db.proposals.put(row)
    const file = await exportBackup()
    expect(JSON.parse(await file.text()).tables.proposals).toEqual([row])

    await db.proposals.clear()
    await importBackup(file, 'merge')
    expect(await db.proposals.toArray()).toEqual([row])

    const old = new Blob([JSON.stringify({ format: 'orfe-backup', version: 1, exportedAt: 1, tables: { prompts: [] } })])
    await importBackup(old, 'replace')
    expect(await db.proposals.toArray()).toEqual([row])
  })

  it('leaves the term index out of the file, and ignores it in one', async () => {
    const chat = await seed()
    await db.searchDocs.put({ n: 1, messageId: 'm1', conversationId: chat.id, terms: ['kissa'], textHash: 'x' })
    const file = await exportBackup()
    expect(JSON.parse(await file.text()).tables).not.toHaveProperty('searchDocs')

    await db.searchDocs.clear()
    const row = { n: 2, messageId: 'm2', conversationId: chat.id, terms: ['koira'], textHash: 'x' }
    const forged = new Blob([JSON.stringify({ format: 'orfe-backup', version: 1, exportedAt: 1, tables: { prompts: [], searchDocs: [row] } })])
    await importBackup(forged, 'replace')
    expect(await db.searchDocs.count()).toBe(0)
  })

  it('a restore brings the term index in line with the file', async () => {
    const chat = await seed()
    const m = await storage.appendMessage(chat.id, 'user', { id: 'v1', content: [{ type: 'text', text: 'kissa' }], status: 'done', createdAt: 1 })
    const file = await exportBackup()
    await importBackup(file, 'replace')
    await vi.waitFor(async () => expect((await searchIndex.search(chat.id, 'kissa', 5)).map((h) => h.messageId)).toEqual([m.id]))
  })

  it('keeps the existing key after replace', async () => {
    await storage.setSettings({ key: 'sk-or-mine' })
    const file = await exportBackup()
    await storage.setSettings({ key: 'sk-or-newer' })
    await importBackup(file, 'replace')
    expect((await storage.getSettings()).key).toBe('sk-or-newer')
  })

  it('keeps the tidy clock and the Undo line on this phone', async () => {
    const run = { runId: 'mine', count: 3 }
    const trace = { at: 5, text: 'Changed 3 notes.' }
    await storage.setSettings({ lastTidyAt: 5, lastTidyRun: run, lastTidyResult: trace })
    const file = await exportBackup()
    const row = JSON.parse(await file.text()).tables.settings[0]
    expect(row.value).not.toHaveProperty('lastTidyAt')
    expect(row.value).not.toHaveProperty('lastTidyRun')
    expect(row.value).not.toHaveProperty('lastTidyResult')

    const forged = { ...row, value: { ...row.value, lastTidyAt: 1, lastTidyRun: { runId: 'old', count: 9 }, lastTidyResult: { at: 1, text: 'old' } } }
    const blob = new Blob([JSON.stringify({ format: 'orfe-backup', version: 1, exportedAt: 1, tables: { settings: [forged] } })])
    await importBackup(blob, 'replace')
    const s = await storage.getSettings()
    expect(s.lastTidyAt).toBe(5)
    expect(s.lastTidyRun).toEqual(run)
    expect(s.lastTidyResult).toEqual(trace)
  })

  it('does not let a file overwrite lastBackupAt', async () => {
    await storage.setSettings({ lastBackupAt: 5 })
    const file = await exportBackup()
    await storage.setSettings({ lastBackupAt: 99 })
    await importBackup(file, 'replace')
    expect((await storage.getSettings()).lastBackupAt).toBe(99)
  })
})

describe('backupDue', () => {
  const s = (lastBackupAt: number | null) => ({ lastBackupAt })
  const now = 100 * DAY
  it('is true after 14 days with new content, false without', () => {
    expect(backupDue(s(now - 15 * DAY), now - 1 * DAY, now)).toBe(true)
    expect(backupDue(s(now - 15 * DAY), now - 16 * DAY, now)).toBe(false) // nothing new
    expect(backupDue(s(now - 3 * DAY), now - 1 * DAY, now)).toBe(false) // too soon
    expect(backupDue(s(null), now - 1 * DAY, now)).toBe(true) // never backed up
    expect(backupDue(s(null), 0, now)).toBe(false) // no content at all
  })
})

describe('restore during a reply', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('is refused, on both modes, and changes nothing', async () => {
    const chat = await seed()
    const file = await exportBackup()
    await storage.updateConversation(chat.id, { title: 'Changed' })
    await storage.appendMessage(chat.id, 'user', { id: 'v', content: [{ type: 'text', text: 'hi' }], status: 'done', createdAt: 1 })
    // A request that hangs until Stop, like a reply that waits.
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) =>
      new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))),
    )
    const running = generate(chat.id, { kind: 'new' }, fallbackModelInfo('a/b'))
    expect(isGenerating(chat.id)).toBe(true)

    await expect(importBackup(file, 'replace')).rejects.toThrow('Wait for the reply to finish, then restore.')
    await expect(importBackup(file, 'merge')).rejects.toThrow('Wait for the reply to finish, then restore.')
    expect((await storage.getConversation(chat.id))?.title).toBe('Changed')

    stop(chat.id)
    await running
    await expect(importBackup(file, 'replace')).resolves.toBeDefined()
    expect((await storage.getConversation(chat.id))?.title).toBe('Hello')
  })
})
