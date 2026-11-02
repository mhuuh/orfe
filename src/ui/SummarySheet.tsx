import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { earlierSpans, onSummaryState, stopSummaries, summariseEarlier, summaryProblem, summaryState } from '../lib/abilities/compaction'
import { blockCapTokens, summaryModelOf } from '../lib/compact/plan'
import { summaries } from '../lib/compact/store'
import { renderMarkdown } from '../lib/markdown'
import { storage } from '../lib/storage'
import type { ContextSetting, Conversation, Settings, Summary } from '../lib/types'
import { shortModel } from './Divider'
import { Sheet } from './Sheet'
import { useCatalog } from './useCatalog'
import { useUnsavedGate } from './useUnsavedGate'
import chat from './ChatSettings.module.css'
import shared from './Settings.module.css'
import css from './SummarySheet.module.css'

/** Characters to a token in the window count. The same count as the cap check in plan.ts. */
const CHARS_PER_TOKEN = 4

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

/** "3 summaries". */
export const summaryCount = (n: number): string => `${n} ${n === 1 ? 'summary' : 'summaries'}`

/** "Messages 1 to 240": the whole range the rows hold. */
export function summaryRange(rows: Pick<Summary, 'fromOrder' | 'toOrder'>[]): string {
  return `Messages ${Math.min(...rows.map((r) => r.fromOrder))} to ${Math.max(...rows.map((r) => r.toOrder))}`
}

const LEVELS = ['chunk', 'chapter']

/** "Messages 1 to 40 · chunk · your edit · messages changed". */
export function summaryLine(s: Summary): string {
  const parts = [summaryRange([s]), LEVELS[s.level] ?? 'condensed']
  if (s.editedByYou) parts.push('your edit')
  if (s.stale) parts.push('messages changed')
  return parts.join(' · ')
}

/** One summary over the whole block's cap: a rollup can't fix that, and his words stay. */
export function overCap(text: string, setting: ContextSetting): boolean {
  return Math.ceil(text.length / CHARS_PER_TOKEN) > blockCapTokens(setting.mode === 'tokens' ? setting.limit : null)
}

const OVER_CAP = 'This is longer than the whole summary block should be. It stays as you wrote it, and each reply costs more.'

interface SectionProps {
  conv: Conversation
  settings: Settings
  /** Compaction runs in this chat. Off, the summaries stay readable. */
  on: boolean
  onRead: () => void
  onPick: () => void
}

/** The Summaries group of the chat settings. Mounted only while they are open, because it reads every message. */
export function SummarySection({ conv, settings, on, onRead, onPick }: SectionProps) {
  const id = conv.id
  const start = conv.windowStartOrder
  const { models } = useCatalog()
  const state = useSyncExternalStore(onSummaryState, () => summaryState(id))
  const data = useLiveQuery(async () => {
    const [rows, messages] = await Promise.all([summaries.list(id), storage.listMessages(id)])
    return { rows, earlier: earlierSpans(start, messages, rows) }
  }, [id, start])
  const model = summaryModelOf(conv, settings)
  const listed = models.find((m) => m.id === model)
  const problem = state.problem ?? (on ? summaryProblem(listed) : null)
  const summarising = state.running && state.total > 0
  const rows = data?.rows ?? []
  const earlier = data?.earlier ?? 0

  return (
    <section className={shared.group}>
      <h3 className={shared.label}>Summaries</h3>
      {rows.length > 0 ? (
        <button className={`${chat.link} ${shared.hinted}`} onClick={onRead}>
          <span>
            <span className={shared.name}>{summaryCount(rows.length)}</span>
            <span className={shared.hint}>{summaryRange(rows)}</span>
          </span>
          <span className={chat.chev} aria-hidden="true">
            View ›
          </span>
        </button>
      ) : (
        <div className={shared.row}>
          <span className={shared.hint}>None yet. They start near the first trim.</span>
        </div>
      )}
      {on && (
        <button className={`${chat.link} ${shared.hinted}`} onClick={onPick}>
          <span>
            <span className={shared.name}>Summary model</span>
            <span className={shared.hint}>{listed?.name ?? shortModel(model)}</span>
          </span>
          <span className={chat.chev} aria-hidden="true">
            ›
          </span>
        </button>
      )}
      {problem && (
        <div className={shared.meta} role="status">
          {problem}
        </div>
      )}
      {on && (earlier > 0 || summarising) && (
        <>
          <div className={shared.row}>
            <span id="summarise-earlier">Summarise earlier messages</span>
            {summarising ? (
              <button className={shared.pill} aria-describedby="summarise-note" onClick={() => stopSummaries(id)}>
                Stop
              </button>
            ) : (
              <button className={shared.pill} aria-describedby="summarise-note" disabled={state.running} onClick={() => void summariseEarlier(id)}>
                Summarise
              </button>
            )}
          </div>
          <div id="summarise-note" className={shared.meta} aria-live="polite">
            {summarising ? `Summarising ${state.done} of ${state.total}…` : `No summary yet for ${plural(earlier, 'part')} of the trimmed history.`}
          </div>
        </>
      )}
    </section>
  )
}

interface CardProps {
  summary: Summary
  setting: ContextSetting
  editing: boolean
  onEdit: () => void
  onDone: () => void
}

function Card({ summary, setting, editing, onEdit, onDone }: CardProps) {
  const html = useMemo(() => renderMarkdown(summary.text), [summary.text])
  return (
    <li className={css.card}>
      <div className={css.line}>
        <span>{summaryLine(summary)}</span>
        {!editing && (
          <button className={css.edit} aria-label={`Edit ${summaryRange([summary])}`} onClick={onEdit}>
            Edit
          </button>
        )}
      </div>
      {editing ? (
        <Editor summary={summary} setting={setting} onDone={onDone} />
      ) : (
        <>
          <div className={css.text} dangerouslySetInnerHTML={{ __html: html }} />
          {overCap(summary.text, setting) && <p className={css.warn}>{OVER_CAP}</p>}
        </>
      )}
    </li>
  )
}

interface EditorProps {
  summary: Summary
  setting: ContextSetting
  onDone: () => void
}

/** Done, Back and the scrim never drop an edit, as with the fields of the chat settings. Cancel does. */
function Editor({ summary, setting, onDone }: EditorProps) {
  const [text, setText] = useState(summary.text)
  const [lost, setLost] = useState(false)
  const dirty = text.trim() !== '' && text !== summary.text
  useUnsavedGate(`summary:${summary.id}`, dirty)

  const latest = useRef({ text, dirty })
  latest.current = { text, dirty }
  const save = useRef(async (): Promise<boolean> => {
    if (!latest.current.dirty) return true
    latest.current.dirty = false
    return summaries.edit(summary.id, latest.current.text)
  })
  useEffect(() => {
    const write = save.current
    return () => void write()
  }, [])

  return (
    <div className={css.editor}>
      <textarea className={css.field} value={text} aria-label={`Summary of ${summaryRange([summary])}`} onChange={(e) => setText(e.target.value)} />
      {overCap(text, setting) && <p className={css.warn}>{OVER_CAP}</p>}
      {lost && (
        <p className={css.warn} role="alert">
          This summary was merged while you typed. Your words were not saved.
        </p>
      )}
      <div className={css.bar}>
        <button
          className={css.quiet}
          onClick={() => {
            latest.current.dirty = false
            onDone()
          }}
        >
          Cancel
        </button>
        <button
          className={css.save}
          disabled={!dirty}
          onClick={() => {
            void save.current().then((ok) => (ok ? onDone() : setLost(true)))
          }}
        >
          Save
        </button>
      </div>
    </div>
  )
}

interface SheetProps {
  open: boolean
  onClose: () => void
  conversationId: string
  setting: ContextSetting
}

/** Every summary of a chat, oldest first, as a model reads them. Nothing about compaction is hidden. */
export function SummarySheet({ open, onClose, conversationId, setting }: SheetProps) {
  const rows = useLiveQuery(async () => (open ? summaries.list(conversationId) : []), [open, conversationId])
  const [editing, setEditing] = useState<string | null>(null)
  useEffect(() => {
    if (!open) setEditing(null)
  }, [open])
  const sorted = useMemo(() => [...(rows ?? [])].sort((a, b) => a.fromOrder - b.fromOrder || b.level - a.level), [rows])

  return (
    <Sheet open={open} onClose={onClose} title="Summaries">
      <ul className={css.list}>
        {sorted.map((s) => (
          <Card key={s.id} summary={s} setting={setting} editing={editing === s.id} onEdit={() => setEditing(s.id)} onDone={() => setEditing(null)} />
        ))}
      </ul>
    </Sheet>
  )
}
