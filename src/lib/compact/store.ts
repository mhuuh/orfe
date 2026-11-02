import { db, storage } from '../storage'
import type { Message, Summary } from '../types'

export interface SummaryChange {
  put?: Summary[]
  remove?: string[]
}

/**
 * The Dexie seam for summaries, as `notes/store.ts` is for notes. Models never see these rows by a
 * tool, and history search never reads them.
 */
export const summaries = {
  list: (conversationId: string): Promise<Summary[]> => db.summaries.where('conversationId').equals(conversationId).toArray(),

  /**
   * Changes rows on a fresh read, in one transaction. `fn` sees the chat as it is now and gives the
   * change, or null to drop it. False when nothing was written: the chat is gone, or `fn` said no.
   * A summary call takes seconds, and this is what stops its reply landing on a chat that moved on.
   */
  change(conversationId: string, fn: (messages: Message[], rows: Summary[]) => SummaryChange | null): Promise<boolean> {
    return db.transaction('rw', db.conversations, db.messages, db.summaries, async () => {
      if (!(await db.conversations.get(conversationId))) return false
      const [messages, rows] = await Promise.all([storage.listMessages(conversationId), summaries.list(conversationId)])
      const change = fn(messages, rows)
      if (!change) return false
      await db.summaries.bulkDelete(change.remove ?? [])
      await db.summaries.bulkPut(change.put ?? [])
      return true
    })
  },

  /** Mikael's own words, all of the text from now on. A change to its messages flags this row and leaves the text. False if the row is gone. */
  edit(id: string, text: string): Promise<boolean> {
    return db.transaction('rw', db.summaries, async () => {
      const row = await db.summaries.get(id)
      if (!row) return false
      const { carried: _whole, ...rest } = row
      await db.summaries.put({ ...rest, text, editedByYou: true })
      return true
    })
  },

  /** Takes a chat's rows out, for Undo to put back. Runs inside the delete's transaction. */
  async removeChat(conversationId: string): Promise<Summary[]> {
    const rows = await summaries.list(conversationId)
    await db.summaries.bulkDelete(rows.map((r) => r.id))
    return rows
  },

  restore: (rows: Summary[]): Promise<unknown> => db.summaries.bulkPut(rows),
}
