import Dexie from 'dexie'
import { beforeEach, describe, expect, it } from 'vitest'
import { db, newId, storage } from './storage'
import type { Message, Version } from './types'

const v = (text: string): Version => ({
  id: newId(),
  content: [{ type: 'text', text }],
  status: 'done',
  createdAt: Date.now(),
})

beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()))
})

describe('storage', () => {
  it('creates a conversation with a fresh sessionId and zero totals', async () => {
    const a = await storage.createConversation()
    const b = await storage.createConversation()
    expect(a.sessionId).toBeTruthy()
    expect(a.sessionId).not.toBe(b.sessionId)
    expect(a.title).toBe('New chat')
    expect(a.systemPromptRef).toBeNull()
    expect(a.capabilityNote).toBe(true)
    expect(a.windowStartMessageId).toBeNull()
    expect(a.nextEffort).toBeNull()
    expect(a.nextModel).toBe((await storage.getSettings()).defaultModel)
    expect(a.totals).toEqual({
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      cost: 0,
    })
    expect(await storage.getConversation(a.id)).toEqual(a)
  })

  it('appendMessage assigns increasing order and bumps updatedAt', async () => {
    const c = await storage.createConversation({ updatedAt: 1 })
    const m1 = await storage.appendMessage(c.id, 'user', v('a'))
    const m2 = await storage.appendMessage(c.id, 'assistant', v('b'))
    expect(m2.order).toBe(m1.order + 1)
    expect(m1.activeVersion).toBe(0)
    expect(m1.pinned).toBe(false)
    expect((await storage.getConversation(c.id))!.updatedAt).toBeGreaterThan(1)
  })

  it('listMessages returns messages sorted by order', async () => {
    const c = await storage.createConversation()
    const m1 = await storage.appendMessage(c.id, 'user', v('a'))
    const m2 = await storage.appendMessage(c.id, 'assistant', v('b'))
    const m3 = await storage.appendMessage(c.id, 'user', v('c'))
    await db.messages.put({ ...m1, order: 10 })
    const other = await storage.createConversation()
    await storage.appendMessage(other.id, 'user', v('x'))
    const list = await storage.listMessages(c.id)
    expect(list.map((m) => m.id)).toEqual([m2.id, m3.id, m1.id])
  })

  it('deleteMessage returns the removed message and restoreMessage puts it back in place', async () => {
    const c = await storage.createConversation()
    await storage.appendMessage(c.id, 'user', v('a'))
    const m2 = await storage.appendMessage(c.id, 'assistant', v('b'))
    await storage.appendMessage(c.id, 'user', v('c'))
    const removed = await storage.deleteMessage(m2.id)
    expect(removed).toEqual(m2)
    expect(await storage.listMessages(c.id)).toHaveLength(2)
    await storage.restoreMessage(removed as Message)
    const list = await storage.listMessages(c.id)
    expect(list.map((m) => m.id)[1]).toBe(m2.id)
    expect(list[1].order).toBe(m2.order)
    expect(await storage.deleteMessage('nope')).toBeUndefined()
  })

  it('deleteConversation removes its messages', async () => {
    const c = await storage.createConversation()
    const other = await storage.createConversation()
    await storage.appendMessage(c.id, 'user', v('a'))
    await storage.appendMessage(other.id, 'user', v('b'))
    await storage.deleteConversation(c.id)
    expect(await storage.getConversation(c.id)).toBeUndefined()
    expect(await storage.listMessages(c.id)).toEqual([])
    expect(await storage.listMessages(other.id)).toHaveLength(1)
  })

  it('mutateSettings re-reads, and writes nothing on a null patch', async () => {
    await storage.setSettings({ key: 'k' })
    const adds = Array.from({ length: 5 }, () =>
      storage.mutateSettings((s) => ({ vaultUsage: { ...s.vaultUsage, cost: s.vaultUsage.cost + 1 } })),
    )
    await Promise.all([...adds, storage.setSettings({ streaming: false })])
    const s = await storage.getSettings()
    expect(s.vaultUsage.cost).toBe(5)
    expect(s.streaming).toBe(false)
    const row = await db.settings.get('settings')
    await storage.mutateSettings(() => null)
    expect(await db.settings.get('settings')).toEqual(row)
  })

  it('settings have defaults: tidying true, summary and tidy models, zero vault usage', async () => {
    expect(await storage.getSettings()).toEqual({
      key: null,
      nanoKey: null,
      nanoRedaction: false,
      streaming: true,
      themeMode: 'system',
      context: { mode: 'tokens', limit: 32000, trimTo: 0.7 },
      anthropicCacheHour: false,
      lastBackupAt: null,
      tidying: true,
      lastTidyAt: null,
      lastTidyRun: null,
      lastTidyResult: null,
      summaryModel: 'google/gemini-3.1-flash-lite',
      tidyModel: 'anthropic/claude-sonnet-5.5',
      vaultUsage: { promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, cost: 0 },
      defaultModel: 'anthropic/claude-sonnet-5.5',
    })
    await storage.setSettings({ streaming: false, key: 'k' })
    const s = await storage.getSettings()
    expect(s.streaming).toBe(false)
    expect(s.key).toBe('k')
    expect(s.themeMode).toBe('system')
  })

  it('cache round-trips with a timestamp', async () => {
    expect(await storage.getCache('x')).toBeUndefined()
    await storage.setCache('x', { a: 1 })
    const got = await storage.getCache<{ a: number }>('x')
    expect(got!.value).toEqual({ a: 1 })
    expect(got!.at).toBeGreaterThan(0)
  })

  it('restore after a newer append keeps distinct orders and puts the restored message first', async () => {
    const c = await storage.createConversation()
    await storage.appendMessage(c.id, 'user', v('a'))
    const last = await storage.appendMessage(c.id, 'assistant', v('b'))
    const removed = (await storage.deleteMessage(last.id)) as Message
    const newer = await storage.appendMessage(c.id, 'user', v('c'))
    expect(newer.order).toBe(removed.order)
    await storage.restoreMessage(removed)
    const list = await storage.listMessages(c.id)
    expect(new Set(list.map((m) => m.order)).size).toBe(3)
    expect(list.map((m) => m.id).slice(1)).toEqual([removed.id, newer.id])
  })

  it('mutateMessage applies the change to the stored copy, not a stale one', async () => {
    const c = await storage.createConversation()
    const m = await storage.appendMessage(c.id, 'assistant', { ...v('a'), status: 'streaming' })
    const stale = { ...m }
    await db.messages.put({ ...m, versions: [{ ...m.versions[0], status: 'done' }] })
    const next = await storage.mutateMessage(stale.id, (x) => ({ ...x, pinned: true }))
    expect(next?.versions[0].status).toBe('done')
    const stored = await db.messages.get(m.id)
    expect(stored?.pinned).toBe(true)
    expect(stored?.versions[0].status).toBe('done')
    expect(await storage.mutateMessage('missing', (x) => x)).toBeUndefined()
  })

  it('mutateConversation patches from the stored copy, with v1 defaults filled', async () => {
    const c = await storage.createConversation()
    // A v1 row: no context, no tokenRatio.
    const { context: _c, tokenRatio: _t, ...v1 } = c
    await db.conversations.put(v1 as typeof c)
    await storage.updateConversation(c.id, { title: 'Renamed elsewhere' })
    const seen: unknown[] = []
    await storage.mutateConversation(c.id, (x) => {
      seen.push(x.context, x.tokenRatio, x.title)
      return { context: { mode: 'messages', limit: 40, trimTo: 0.7 } }
    })
    expect(seen).toEqual([null, 1, 'Renamed elsewhere'])
    const stored = await storage.getConversation(c.id)
    expect(stored?.context).toEqual({ mode: 'messages', limit: 40, trimTo: 0.7 })
    expect(stored?.title).toBe('Renamed elsewhere')
    expect(await storage.mutateConversation('missing', () => ({ title: 'x' }))).toBe(false)
  })
})

describe('raising the context limit lets a trimmed window grow back', () => {
  const start = { windowStartMessageId: 'm7', windowStartOrder: 7 }
  const cleared = { windowStartMessageId: null, windowStartOrder: null }
  const own = (limit: number) => ({ mode: 'tokens' as const, limit, trimTo: 0.7 })
  const windowOf = async (id: string) => {
    const c = (await storage.getConversation(id))!
    return { windowStartMessageId: c.windowStartMessageId, windowStartOrder: c.windowStartOrder }
  }

  it('setChatContext: raising the chat limit clears the stored start; lowering keeps it', async () => {
    const c = await storage.createConversation({ ...start, context: own(16000) })
    await storage.setChatContext(c.id, (cur) => ({ ...cur!, limit: 8000 }))
    expect(await windowOf(c.id)).toEqual(start)
    expect((await storage.getConversation(c.id))!.context).toEqual(own(8000))
    await storage.setChatContext(c.id, (cur) => ({ ...cur!, trimTo: 0.9 }))
    expect(await windowOf(c.id)).toEqual(start)
    await storage.setChatContext(c.id, (cur) => ({ ...cur!, limit: 48000 }))
    expect(await windowOf(c.id)).toEqual(cleared)
    expect((await storage.getConversation(c.id))!.context).toEqual({ mode: 'tokens', limit: 48000, trimTo: 0.9 })
  })

  it('setChatContext: the fn gets the default for a chat without its own setting', async () => {
    const c = await storage.createConversation({ ...start })
    const seen: unknown[] = []
    await storage.setChatContext(c.id, (cur, def) => {
      seen.push(cur, def)
      return { ...(cur ?? def) }
    })
    expect(seen).toEqual([null, { mode: 'tokens', limit: 32000, trimTo: 0.7 }])
    expect(await windowOf(c.id)).toEqual(start) // same limit: not a raise
    expect(await storage.setChatContext('missing', () => null)).toBe(false)
  })

  it('setChatContext: switching back to a higher default is a raise; to a lower one is not', async () => {
    const low = await storage.createConversation({ ...start, context: own(8000) })
    await storage.setChatContext(low.id, () => null)
    expect(await windowOf(low.id)).toEqual(cleared)
    const high = await storage.createConversation({ ...start, context: own(64000) })
    await storage.setChatContext(high.id, () => null)
    expect(await windowOf(high.id)).toEqual(start)
  })

  it('setDefaultContext: raising clears the start only for chats that use the default', async () => {
    const inherits = await storage.createConversation({ ...start })
    const custom = await storage.createConversation({ ...start, context: own(8000) })
    // A v1 row has no context field at all: it uses the default too.
    const v1 = await storage.createConversation({ ...start })
    const { context: _c, ...v1row } = v1
    await db.conversations.put(v1row as typeof v1)

    await storage.setDefaultContext({ limit: 16000 })
    expect((await storage.getSettings()).context).toEqual(own(16000))
    expect(await windowOf(inherits.id)).toEqual(start)

    await storage.setDefaultContext({ limit: 64000 })
    expect((await storage.getSettings()).context).toEqual(own(64000))
    expect(await windowOf(inherits.id)).toEqual(cleared)
    expect(await windowOf(v1.id)).toEqual(cleared)
    expect(await windowOf(custom.id)).toEqual(start)
  })
})

describe('schema v3 and vault defaults', () => {
  it('old rows read with abilities null, plain false, notesIndex null, summaryBlock null', async () => {
    const c = await storage.createConversation()
    const { abilities: _a, plain: _p, notesIndex: _n, summaryBlock: _s, ...old } = c
    await db.conversations.put(old as typeof c)
    for (const got of [await storage.getConversation(c.id), (await storage.listConversations())[0]]) {
      expect(got?.abilities).toBeNull()
      expect(got?.plain).toBe(false)
      expect(got?.notesIndex).toBeNull()
      expect(got?.summaryBlock).toBeNull()
    }
    const seen: unknown[] = []
    await storage.mutateConversation(c.id, (x) => {
      seen.push(x.abilities, x.plain, x.notesIndex, x.summaryBlock)
      return {}
    })
    expect(seen).toEqual([null, false, null, null])
  })

  it('a new conversation has the vault fields', async () => {
    const c = await storage.createConversation()
    expect([c.abilities, c.plain, c.notesIndex, c.summaryBlock]).toEqual([null, false, null, null])
  })

  it('the new tables exist and take rows', async () => {
    await db.notes.add({
      id: 'n', shelf: 'shared', path: 'a/b', aliases: [], description: 'd', tags: [], body: '', protected: false,
      bodyHash: 'h', version: 1, supersedes: null, updatedAt: 1, deletedAt: null,
    })
    await db.noteRevisions.add({ id: 'r', noteId: 'n', version: 1, before: null, after: null, writer: 'you', messageId: null, callId: null, runId: null, at: 1 })
    await db.summaries.add({ id: 's', conversationId: 'c', level: 0, fromOrder: 1, toOrder: 2, sourceHash: 'h', text: 't', model: 'm', stale: false, editedByYou: false })
    expect(await db.notes.where('[shelf+path]').equals(['shared', 'a/b']).count()).toBe(1)
    expect(await db.noteRevisions.where('[noteId+version]').equals(['n', 1]).count()).toBe(1)
    expect(await db.summaries.where('[conversationId+level]').equals(['c', 0]).count()).toBe(1)
  })
})

describe('schema v5 and proposals', () => {
  it('a v4 database upgrades without losing rows, and a run can be found by its id', async () => {
    db.close()
    await Dexie.delete('orfe')
    const old = new Dexie('orfe')
    old.version(4).stores({
      conversations: 'id, updatedAt',
      messages: 'id, conversationId, [conversationId+order]',
      settings: 'k',
      cache: 'k',
      prompts: 'id, parentId',
      notes: 'id, shelf, [shelf+path], deletedAt',
      noteRevisions: 'id, noteId, callId, [noteId+version]',
      summaries: 'id, conversationId, [conversationId+level]',
      searchDocs: 'n, &messageId, conversationId, *terms',
    })
    await old.open()
    await old.table('noteRevisions').bulkAdd([
      { id: 'a', noteId: 'n', version: 1, runId: 'r1' },
      { id: 'b', noteId: 'n', version: 2, runId: null },
    ])
    await old.table('notes').add({ id: 'n', shelf: 'shared', path: 'a' })
    old.close()

    await db.open()
    expect(await db.notes.count()).toBe(1)
    expect(await db.noteRevisions.count()).toBe(2)
    expect((await db.noteRevisions.where('runId').equals('r1').toArray()).map((r) => r.id)).toEqual(['a'])
    expect(await db.proposals.count()).toBe(0)
    await db.proposals.add({ id: 'p', kind: 'delete', noteIds: ['n'], reason: 'r', createdAt: 1 })
    expect(await db.proposals.orderBy('createdAt').count()).toBe(1)
  })
})

describe('schema v2 and prompts', () => {
  it('v1 database upgrades to v2 without losing rows', async () => {
    db.close()
    await Dexie.delete('orfe')
    const old = new Dexie('orfe')
    old.version(1).stores({
      conversations: 'id, updatedAt',
      messages: 'id, conversationId, [conversationId+order]',
      settings: 'k',
      cache: 'k',
    })
    await old.table('conversations').add({
      id: 'c1',
      title: 'Old chat',
      createdAt: 1,
      updatedAt: 2,
      sessionId: 's',
      systemPromptRef: null,
      capabilityNote: true,
      windowStartMessageId: null,
      nextModel: 'm',
      nextEffort: null,
      totals: { promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, cost: 0 },
    })
    await old.table('messages').add({
      id: 'm1',
      conversationId: 'c1',
      order: 1,
      role: 'user',
      versions: [v('hi')],
      activeVersion: 0,
      pinned: false,
      createdAt: 1,
    })
    old.close()
    await db.open()
    expect(await db.messages.count()).toBe(1)
    expect(await db.conversations.count()).toBe(1)
    const c = await storage.getConversation('c1')
    expect(c?.title).toBe('Old chat')
    expect(c?.context).toBeNull()
    expect(c?.tokenRatio).toBe(1)
    expect(c?.lastRequest).toBeNull()
    expect(c?.windowStartOrder).toBeNull()
    expect((await storage.listConversations())[0].context).toBeNull()
  })

  it('savePrompt sets versionHash and updatedAt', async () => {
    const before = Date.now()
    const p = await storage.savePrompt({ name: 'Terse', parentId: null, text: 'Be brief.' })
    expect(p.id).toBeTruthy()
    expect(p.versionHash).toMatch(/^[0-9a-f]{8}$/)
    expect(p.updatedAt).toBeGreaterThanOrEqual(before)
    const p2 = await storage.savePrompt({ id: p.id, name: 'Terse', parentId: null, text: 'Be very brief.' })
    expect(p2.id).toBe(p.id)
    expect(p2.versionHash).not.toBe(p.versionHash)
    expect(await storage.getPrompt(p.id)).toEqual(p2)
  })

  it('savePrompt stores abilities, and a save without them clears them', async () => {
    const p = await storage.savePrompt({ name: 'Terse', parentId: null, text: 'x', abilities: { notes: false } })
    expect((await storage.getPrompt(p.id))?.abilities).toEqual({ notes: false })
    await storage.savePrompt({ id: p.id, name: 'Terse', parentId: null, text: 'x' })
    expect(await storage.getPrompt(p.id)).not.toHaveProperty('abilities')
  })

  it('listPrompts sorts by name', async () => {
    await storage.savePrompt({ name: 'banana', parentId: null, text: 'x' })
    await storage.savePrompt({ name: 'Apple', parentId: null, text: 'x' })
    await storage.savePrompt({ name: 'cherry', parentId: null, text: 'x' })
    expect((await storage.listPrompts()).map((p) => p.name)).toEqual(['Apple', 'banana', 'cherry'])
  })

  it('deletePrompt refuses while variants exist', async () => {
    const parent = await storage.savePrompt({ name: 'Parent', parentId: null, text: 'x' })
    const child = await storage.savePrompt({ name: 'Child', parentId: parent.id, text: 'y' })
    expect(await storage.deletePrompt(parent.id)).toBe('has-variants')
    expect(await storage.getPrompt(parent.id)).toBeDefined()
    expect(await storage.deletePrompt(child.id)).toBe('deleted')
    expect(await storage.deletePrompt(parent.id)).toBe('deleted')
    expect(await storage.listPrompts()).toEqual([])
  })

  it('settings default context is tokens 32000 at 0.7', async () => {
    const s = await storage.getSettings()
    expect(s.context).toEqual({ mode: 'tokens', limit: 32000, trimTo: 0.7 })
    expect(s.anthropicCacheHour).toBe(false)
    // an old stored row without the new fields, and a partial context, still resolve
    await db.settings.put({ k: 'settings', value: { key: 'k', context: { limit: 100 } }, at: 1 })
    const s2 = await storage.getSettings()
    expect(s2.key).toBe('k')
    expect(s2.context).toEqual({ mode: 'tokens', limit: 100, trimTo: 0.7 })
  })
})
