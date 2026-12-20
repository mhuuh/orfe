import { raisesLimit } from './context'
import { db } from './db'
import { hashText } from './hash'
import { isNanoModel } from './providers'
import type { Conversation, ContextSetting, Message, Prompt, Role, Settings, Usage, Version } from './types'

export { db }

/** The patch that clears a chat's stored window start: the next send starts from the beginning (trimming if needed). */
export const NO_WINDOW_START = { windowStartMessageId: null, windowStartOrder: null } as const satisfies Partial<Conversation>

export const newId = (): string => crypto.randomUUID()

export const zeroUsage = (): Usage => ({
  promptTokens: 0,
  completionTokens: 0,
  cachedTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  cost: 0,
})

export const addUsage = (a: Usage, b: Usage, sign: 1 | -1 = 1): Usage => ({
  promptTokens: a.promptTokens + sign * b.promptTokens,
  completionTokens: a.completionTokens + sign * b.completionTokens,
  cachedTokens: a.cachedTokens + sign * b.cachedTokens,
  cacheWriteTokens: a.cacheWriteTokens + sign * b.cacheWriteTokens,
  reasoningTokens: a.reasoningTokens + sign * b.reasoningTokens,
  cost: a.cost + sign * b.cost,
})

export const DEFAULT_SETTINGS: Settings = {
  key: null,
  nanoKey: null,
  nanoRedaction: false,
  streaming: true,
  themeMode: 'system',
  defaultModel: 'anthropic/claude-sonnet-5.5',
  context: { mode: 'tokens', limit: 32000, trimTo: 0.7 },
  anthropicCacheHour: false,
  lastBackupAt: null,
  tidying: true,
  lastTidyAt: null,
  lastTidyRun: null,
  lastTidyResult: null,
  // Checked against the live catalog on 2026-11-01: 1M context, and reasoning is not mandatory.
  summaryModel: 'google/gemini-3.1-flash-lite',
  tidyModel: 'anthropic/claude-sonnet-5.5',
  vaultUsage: zeroUsage(),
}

/** Fills fields that older rows do not have. Not written back. */
function withConversationDefaults(c: Conversation): Conversation {
  return {
    ...c,
    context: c.context ?? null,
    windowStartOrder: c.windowStartOrder ?? null,
    lastRequest: c.lastRequest ?? null,
    tokenRatio: c.tokenRatio ?? 1,
    abilities: c.abilities ?? null,
    plain: c.plain ?? false,
    notesIndex: c.notesIndex ?? null,
    summaryBlock: c.summaryBlock ?? null,
    summaryModel: c.summaryModel ?? null,
    summaryFrom: c.summaryFrom ?? null,
    stripThrough: c.stripThrough ?? null,
  }
}

export interface Storage {
  listConversations(): Promise<Conversation[]>
  getConversation(id: string): Promise<Conversation | undefined>
  createConversation(init?: Partial<Conversation>): Promise<Conversation>
  updateConversation(id: string, patch: Partial<Conversation>): Promise<void>
  /** Re-reads the conversation (defaults filled) inside a write transaction and applies the patch `fn` returns. False if it is gone. */
  mutateConversation(id: string, fn: (c: Conversation) => Partial<Conversation>): Promise<boolean>
  /**
   * Sets the chat's own context. `fn` gets the chat's own setting (null = it uses the default) and
   * the default, and returns the new own setting (null = use the default). When the effective limit
   * goes up, the stored window start is cleared so trimmed messages can come back. False if it is gone.
   */
  setChatContext(
    id: string,
    fn: (own: ContextSetting | null, def: ContextSetting) => ContextSetting | null,
  ): Promise<boolean>
  /** Patches the default context. Raising its limit clears the stored window start of every chat that uses the default. */
  setDefaultContext(patch: Partial<ContextSetting>): Promise<void>
  deleteConversation(id: string): Promise<void>
  listMessages(conversationId: string): Promise<Message[]>
  deleteMessage(id: string): Promise<Message | undefined>
  restoreMessage(m: Message): Promise<void>
  /** Re-reads the message inside a write transaction and stores what `fn` returns. */
  mutateMessage(id: string, fn: (m: Message) => Message): Promise<Message | undefined>
  appendMessage(conversationId: string, role: Role, first: Version): Promise<Message>
  listPrompts(): Promise<Prompt[]>
  getPrompt(id: string): Promise<Prompt | undefined>
  savePrompt(p: { id?: string; name: string; parentId: string | null; text: string; abilities?: Record<string, boolean> }): Promise<Prompt>
  /** Refuses (and deletes nothing) while other prompts name this one as their parent. */
  deletePrompt(id: string): Promise<'deleted' | 'has-variants'>
  getSettings(): Promise<Settings>
  setSettings(patch: Partial<Settings>): Promise<void>
  /** Re-reads the settings inside a write transaction and applies the patch `fn` returns. Null: no change. */
  mutateSettings(fn: (s: Settings) => Partial<Settings> | null): Promise<void>
  getCache<T>(key: string): Promise<{ value: T; at: number } | undefined>
  setCache<T>(key: string, value: T): Promise<void>
}

const SETTINGS_KEY = 'settings'

async function getSettings(): Promise<Settings> {
  const row = await db.settings.get(SETTINGS_KEY)
  const stored = (row?.value ?? {}) as Partial<Settings>
  const context: ContextSetting = { ...DEFAULT_SETTINGS.context, ...stored.context }
  const vaultUsage: Usage = { ...zeroUsage(), ...stored.vaultUsage }
  return { ...DEFAULT_SETTINGS, ...stored, context, vaultUsage }
}

async function mutateSettings(fn: (s: Settings) => Partial<Settings> | null): Promise<void> {
  await db.transaction('rw', db.settings, async () => {
    const s = await getSettings()
    const patch = fn(s)
    if (patch) await db.settings.put({ k: SETTINGS_KEY, value: { ...s, ...patch }, at: Date.now() })
  })
}

export const storage: Storage = {
  async listConversations() {
    return (await db.conversations.orderBy('updatedAt').reverse().toArray()).map(withConversationDefaults)
  },
  async getConversation(id) {
    const c = await db.conversations.get(id)
    return c && withConversationDefaults(c)
  },
  async createConversation(init = {}) {
    const now = Date.now()
    const settings = await getSettings()
    const c: Conversation = {
      id: newId(),
      title: 'New chat',
      createdAt: now,
      updatedAt: now,
      sessionId: newId(),
      systemPromptRef: null,
      capabilityNote: true,
      windowStartMessageId: null,
      nextModel: settings.defaultModel,
      nextEffort: null,
      totals: zeroUsage(),
      context: null,
      windowStartOrder: null,
      lastRequest: null,
      tokenRatio: 1,
      abilities: null,
      plain: isNanoModel(init.nextModel ?? settings.defaultModel),
      notesIndex: null,
      summaryBlock: null,
      summaryModel: null,
      summaryFrom: null,
      stripThrough: null,
      ...init,
    }
    await db.conversations.add(c)
    return c
  },
  async updateConversation(id, patch) {
    await db.conversations.update(id, patch)
  },
  async mutateConversation(id, fn) {
    return db.transaction('rw', db.conversations, async () => {
      const c = await db.conversations.get(id)
      if (!c) return false
      await db.conversations.update(id, fn(withConversationDefaults(c)))
      return true
    })
  },
  async setChatContext(id, fn) {
    return db.transaction('rw', db.conversations, db.settings, async () => {
      const row = await db.conversations.get(id)
      if (!row) return false
      const c = withConversationDefaults(row)
      const def = (await getSettings()).context
      const next = fn(c.context, def)
      const patch: Partial<Conversation> = { context: next }
      if (raisesLimit(c.context ?? def, next ?? def)) Object.assign(patch, NO_WINDOW_START)
      await db.conversations.update(id, patch)
      return true
    })
  },
  async setDefaultContext(patch) {
    await db.transaction('rw', db.settings, db.conversations, async () => {
      const s = await getSettings()
      const next = { ...s.context, ...patch }
      // setSettings replaces nested objects: always write the whole context.
      await db.settings.put({ k: SETTINGS_KEY, value: { ...s, context: next }, at: Date.now() })
      if (!raisesLimit(s.context, next)) return
      await db.conversations
        .filter((c) => (c.context ?? null) === null && ((c.windowStartMessageId ?? null) !== null || (c.windowStartOrder ?? null) !== null))
        .modify(NO_WINDOW_START)
    })
  },
  async deleteConversation(id) {
    await db.transaction('rw', db.conversations, db.messages, async () => {
      await db.messages.where('conversationId').equals(id).delete()
      await db.conversations.delete(id)
    })
  },
  listMessages: (conversationId) =>
    db.messages
      .where('[conversationId+order]')
      .between([conversationId, -Infinity], [conversationId, Infinity])
      .toArray(),
  async deleteMessage(id) {
    return db.transaction('rw', db.messages, async () => {
      const m = await db.messages.get(id)
      if (m) await db.messages.delete(id)
      return m
    })
  },
  async restoreMessage(m) {
    await db.transaction('rw', db.messages, async () => {
      const clash = await db.messages
        .where('[conversationId+order]')
        .equals([m.conversationId, m.order])
        .first()
      if (clash && clash.id !== m.id) {
        const later = await db.messages
          .where('[conversationId+order]')
          .between([m.conversationId, m.order], [m.conversationId, Infinity])
          .toArray()
        await db.messages.bulkPut(later.map((x) => ({ ...x, order: x.order + 1 })))
      }
      await db.messages.put(m)
    })
  },
  async mutateMessage(id, fn) {
    return db.transaction('rw', db.messages, async () => {
      const m = await db.messages.get(id)
      if (!m) return undefined
      const next = fn(m)
      await db.messages.put(next)
      return next
    })
  },
  async appendMessage(conversationId, role, first) {
    return db.transaction('rw', db.messages, db.conversations, async () => {
      const last = await db.messages
        .where('[conversationId+order]')
        .between([conversationId, -Infinity], [conversationId, Infinity])
        .last()
      const now = Date.now()
      const m: Message = {
        id: newId(),
        conversationId,
        order: (last?.order ?? 0) + 1,
        role,
        versions: [first],
        activeVersion: 0,
        pinned: false,
        createdAt: now,
      }
      await db.messages.add(m)
      await db.conversations.update(conversationId, { updatedAt: now })
      return m
    })
  },
  async listPrompts() {
    const all = await db.prompts.toArray()
    return all.sort((a, b) => a.name.localeCompare(b.name))
  },
  getPrompt: (id) => db.prompts.get(id),
  async savePrompt(p) {
    const row: Prompt = {
      id: p.id ?? newId(),
      name: p.name,
      parentId: p.parentId,
      text: p.text,
      updatedAt: Date.now(),
      versionHash: hashText(p.text),
      ...(p.abilities ? { abilities: p.abilities } : {}),
    }
    await db.prompts.put(row)
    return row
  },
  async deletePrompt(id) {
    return db.transaction('rw', db.prompts, async () => {
      if ((await db.prompts.where('parentId').equals(id).count()) > 0) return 'has-variants'
      await db.prompts.delete(id)
      return 'deleted'
    })
  },
  getSettings,
  setSettings: (patch) => mutateSettings(() => patch),
  mutateSettings,
  async getCache<T>(key: string) {
    const row = await db.cache.get(key)
    return row ? { value: row.value as T, at: row.at } : undefined
  },
  async setCache<T>(key: string, value: T) {
    await db.cache.put({ k: key, value, at: Date.now() })
  },
}
