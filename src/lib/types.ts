export type Role = 'user' | 'assistant' | 'divider'

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'media'; blobId: string; mime: string; name?: string }
  | ToolPart

/** A tool step lives inside the reply, in order, so a reply stays one message. */
export interface ToolPart {
  type: 'tool'
  callId: string
  round: number
  /** Who made the call. Continue may switch model in the middle of a reply. */
  model: string
  name: string
  args: unknown
  /** Always stored whole. Stripping happens at render time only. */
  result: string
  status: 'running' | 'done' | 'error' | 'stopped'
  /** A write that was undone. */
  undone?: boolean
  /** A reroll or a delete tried to undo this write, but the note changed later, so it stays. */
  kept?: boolean
}

export type VersionStatus = 'streaming' | 'done' | 'stopped' | 'interrupted' | 'error'

export interface Reasoning {
  text: string
  details: unknown[]
  durationMs: number
}

export interface Usage {
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  cost: number
}

export interface Version {
  id: string
  content: ContentPart[]
  status: VersionStatus
  model?: string
  provider?: string
  promptRef?: string | null
  promptVersionHash?: string
  reasoningEffort?: string
  reasoning?: Reasoning | null
  usage?: Usage
  generationId?: string
  finishReason?: string
  error?: string | null
  createdAt: number
  editedAt?: number
  /** The reasoning_details of each tool round, stored unchanged. */
  roundReasoning?: unknown[][]
  /** The step that waits for a visible OK (spec §13). Only counts while the version streams. */
  waitingFor?: string
}

export interface Message {
  id: string
  conversationId: string
  order: number
  role: Role
  versions: Version[]
  activeVersion: number
  pinned: boolean
  dividerLabel?: string
  createdAt: number
}

/** One message in the term index. Rebuilt from messages, so it is never backed up. */
export interface SearchDoc {
  /**
   * The primary key: a number that sorts by message time, newest lowest. Each index entry repeats
   * the primary key, so a number here makes the index 60% smaller than a message id would.
   */
  n: number
  messageId: string
  conversationId: string
  /** Each term starts with the chat id. See `filed` in search/termIndex.ts. */
  terms: string[]
  /** Of the indexed text. A backfill pass uses it to see that a row is out of date. */
  textHash: string
}

export interface Prompt {
  id: string
  name: string
  parentId: string | null
  text: string
  updatedAt: number
  versionHash: string
  abilities?: Record<string, boolean>
}

export interface ContextSetting {
  mode: 'tokens' | 'messages'
  limit: number
  trimTo: number
}

export interface LastRequest {
  model: string
  provider: string | null
  /** Hash of the tools JSON. Null: no tools. Rows stored before this field have none. */
  toolsHash: string | null
  prefixHash: string
  prefixCount: number
  at: number
}

export interface Conversation {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  sessionId: string
  systemPromptRef: string | null
  capabilityNote: boolean
  windowStartMessageId: string | null
  nextModel: string
  nextEffort: string | null
  totals: Usage
  /** null = use the global setting */
  context: ContextSetting | null
  windowStartOrder: number | null
  lastRequest: LastRequest | null
  tokenRatio: number
  /** null = the defaults. */
  abilities: Record<string, boolean> | null
  /** True: no tools and no vault text in this chat. */
  plain: boolean
  /** Frozen text of the notes index. It changes only at a trim or a cold moment. */
  notesIndex: string | null
  /** Frozen text of the summaries. It changes only at a trim or a cold moment. */
  summaryBlock: string | null
  /** This chat's own summary model. Null: the one in Settings. */
  summaryModel: string | null
  /**
   * The window start when compaction first ran here, and 0 if there was none. What lies before it
   * is older than compaction, and waits for "Summarise earlier messages". What leaves the window
   * after it is a late chunk, and is filled in by itself. Null: compaction has not run here yet.
   */
  summaryFrom: number | null
  /**
   * Big tool results go out as pointers up to this order. A trim sets it, since the prefix is broken
   * there anyway. It stays stored, so that a later warm send sends the same bytes. Null: no trim has
   * stripped anything yet.
   */
  stripThrough: number | null
}

export interface Note {
  id: string
  /** 'shared' or a conversation id. */
  shelf: string
  /** Like 'lists/insects'. Unique per shelf, ignoring case. */
  path: string
  /** Old places of a moved note, as '<shelf>/<path>'. Lookups follow them, ignoring case. */
  aliases: string[]
  /** One line. Required. Shown in the index. */
  description: string
  tags: string[]
  /** Markdown. */
  body: string
  protected: boolean
  bodyHash: string
  version: number
  supersedes: string | null
  updatedAt: number
  deletedAt: number | null
}

export interface NoteRevision {
  id: string
  noteId: string
  version: number
  /** null for a create. */
  before: Note | null
  /** null for a soft delete. */
  after: Note | null
  /** A model id, 'you' or 'tidy'. */
  writer: string
  messageId: string | null
  /** Survives Edit and Continue, which copy ToolParts to a new version. */
  callId: string | null
  /** Set for a tidy run. */
  runId: string | null
  /** This row is an undo: the id of the revision it took back. */
  undoes?: string
  /** This row keeps the words of a note that merged into this one, with its id and its path then. */
  mergedFrom?: { id: string; path: string }
  /** This row is the merged text. */
  merged?: true
  at: number
}

/**
 * A change that waits for Mikael's tap. `path`: on a merge, where the merged note goes, in the form
 * a tool writes it. The shelf is the one its notes are on. A dismissed row is only a mark, with
 * sorted ids and no text: it stops the same kind for the same notes from coming back.
 */
export interface Proposal {
  id: string
  kind: 'merge' | 'delete'
  noteIds: string[]
  mergedBody?: string
  path?: string
  reason: string
  createdAt: number
  /**
   * Mikael said no. It stays a no when the notes change later: he said these are not one thing, and
   * an edit rarely changes that. Else a note that a model keeps writing would bring the card back.
   */
  dismissedAt?: number
}

export interface Summary {
  id: string
  conversationId: string
  /** 0 is a chunk, 1 a chapter, 2 and up are stacked. */
  level: number
  fromOrder: number
  toOrder: number
  /** Of the active text in the span. */
  sourceHash: string
  text: string
  model: string
  stale: boolean
  /** Mikael's words are in this row, so it is flagged and never redone. */
  editedByYou: boolean
  /**
   * On a rollup: his words, as they stand at the end of `text`, after the model's. Left out on a row
   * he edited himself, where all of `text` is his.
   */
  carried?: string
}

export interface Settings {
  key: string | null
  /** NanoGPT credential; local only, excluded from backups. */
  nanoKey: string | null
  /** NanoGPT: mask personal details (Tinfoil) before the model sees them. Costs extra; fails when the detector is down. */
  nanoRedaction: boolean
  streaming: boolean
  themeMode: 'system' | 'light' | 'dark'
  defaultModel: string
  context: ContextSetting
  anthropicCacheHour: boolean
  /** When the user last saved a backup file. Null: never. Stays on this phone; a backup file never sets it. */
  lastBackupAt: number | null
  tidying: boolean
  /** When a tidy run last started. Null: never. */
  lastTidyAt: number | null
  /**
   * The last run that changed a note, for the "Tidied 3 notes" line. Null: none yet, or undone.
   * `count` stays 0 until the run ends. `shown`: the line has shown, so it doesn't show again.
   */
  lastTidyRun: { runId: string; count: number; shown?: true } | null
  /** How the last run ended, in words: what it did, or why it failed. Null: no run yet. */
  lastTidyResult: { at: number; text: string } | null
  summaryModel: string
  tidyModel: string
  /** Cost of tidy runs. A summary or a digest belongs to a chat, so it goes in that chat's totals. */
  vaultUsage: Usage
}
