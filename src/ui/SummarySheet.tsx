import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { earlierSpans, onSummaryState, stopSummaries, summariseEarlier, summaryProblem, summaryState } from '../lib/abilities/compaction'
import { blockCapTokens, carriedText, summaryModelOf } from '../lib/compact/plan'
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
  if (s.carried !== undefined) parts.push('holds your words')
  else if (s.editedByYou) parts.push('your edit')
  if (s.stale) parts.push('messages changed')
  return parts.join(' · ')
}

/** Text over the whole block's cap. A rollup can't fix that when the text is his. */
export function overCap(text: string, setting: ContextSetting): boolean {
  return Math.ceil(text.length / CHARS_PER_TOKEN) > blockCapTokens(setting.mode === 'tokens' ? setting.limit : null)
}

/** His own words, across the rows, fill the block. Nothing cuts them, so this is the only word on it. */
export const ownWordsOverCap = (rows: Summary[], setting: ContextSetting): boolean => overCap(carriedText(rows) ?? '', setting)

const OVER_CAP = 'This is longer than the whole summary block should be. It stays as you wrote it, and each reply costs more.'
const OWN_OVER_CAP = 'Your own words are longer than the whole summary block should be. They stay as you wrote them, and each reply costs more.'

/** What he is typing. It lives in the sheet, so a merge that takes the row can't take his words. */
export interface Draft {
  /** The row as it was when he began. */
  row: Summary
  text: string
}

const unsaved = (d: Draft): boolean => d.text.trim() !== '' && d.text !== d.row.text

/** The rows to show, oldest first. A row he is editing stays on screen, from the draft, after a merge takes it. */
export function shownRows(rows: Summary[], draft: Draft | null): { list: Summary[]; gone: boolean } {
  const gone = draft !== null && !rows.some((r) => r.id === draft.row.id)
  const list = gone ? [...rows, draft.row] : [...rows]
  return { list: list.sort((a, b) => a.fromOrder - b.fromOrder || b.level - a.level), gone }
}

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
  if (!on && rows.length === 0 && !summarising) return null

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
        on && (
          <div className={shared.row}>
            <span className={shared.hint}>None yet. They start near the first trim.</span>
          </div>
        )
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
      {on && state.skipped > 0 && (
        <div className={shared.meta} role="status">
          {`${plural(state.skipped, 'part')} could not be summarised. The next try comes after a pause.`}
        </div>
      )}
      {/* Stop stays while a run goes on, whatever the switch says, or nothing could stop it. */}
      {(summarising || (on && earlier > 0)) && (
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
  /** What he is typing here. Null: not editing this row. */
  draft: Draft | null
  /** A merge took this row. */
  gone: boolean
  /** No draft is open anywhere. One draft at a time: a second Edit would drop the first. */
  free: boolean
  onEdit: () => void
  onText: (text: string) => void
  onDone: () => void
}

function Card({ summary, setting, draft, gone, free, onEdit, onText, onDone }: CardProps) {
  const html = useMemo(() => renderMarkdown(summary.text), [summary.text])
  return (
    <li className={css.card}>
      <div className={css.line}>
        <span>{summaryLine(summary)}</span>
        {free && (
          <button className={css.edit} aria-label={`Edit ${summaryRange([summary])}`} onClick={onEdit}>
            Edit
          </button>
        )}
      </div>
      {draft ? (
        <Editor draft={draft} gone={gone} setting={setting} onText={onText} onDone={onDone} />
      ) : (
        <div className={css.text} dangerouslySetInnerHTML={{ __html: html }} />
      )}
    </li>
  )
}

interface EditorProps {
  draft: Draft
  gone: boolean
  setting: ContextSetting
  onText: (text: string) => void
  onDone: () => void
}

function Editor({ draft, gone, setting, onText, onDone }: EditorProps) {
  const { row, text } = draft

  // The field grows with the text, so the word on the merge can land below the screen.
  const alert = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (gone) alert.current?.scrollIntoView({ block: 'nearest' })
  }, [gone])

  return (
    <div className={css.editor}>
      <textarea className={css.field} value={text} aria-label={`Summary of ${summaryRange([row])}`} onChange={(e) => onText(e.target.value)} />
      {overCap(text, setting) && <p className={css.warn}>{OVER_CAP}</p>}
      {gone && (
        <p ref={alert} className={css.warn} role="alert">
          This summary was merged while you typed, so your words can't be saved here. Copy them before you close this.
        </p>
      )}
      <div className={css.bar}>
        <button className={css.quiet} onClick={onDone}>
          {gone ? 'Discard' : 'Cancel'}
        </button>
        {!gone && (
          <button
            className={css.save}
            disabled={!unsaved(draft)}
            onClick={() => {
              // If a merge got there first, the row leaves the list and this editor says so.
              void summaries.edit(row.id, text).then((saved) => saved && onDone())
            }}
          >
            Save
          </button>
        )}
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

/**
 * Every summary of a chat, oldest first, as a model reads them. Nothing about compaction is hidden.
 * Done, Back and the scrim never drop an edit, as with the fields of the chat settings. Cancel does.
 * If a merge took the row, the draft stays through a close, under the update gate, until Discard.
 */
export function SummarySheet({ open, onClose, conversationId, setting }: SheetProps) {
  const rows = useLiveQuery(async () => (open ? summaries.list(conversationId) : undefined), [open, conversationId])
  const [draft, setDraft] = useState<Draft | null>(null)

  const latest = useRef(draft)
  latest.current = draft
  useUnsavedGate(`summaries:${conversationId}`, draft !== null && unsaved(draft))
  const save = useRef(async (): Promise<boolean> => {
    const d = latest.current
    return !d || !unsaved(d) || summaries.edit(d.row.id, d.text)
  })
  useEffect(() => {
    if (!open) void save.current().then((saved) => saved && setDraft(null))
  }, [open])
  useEffect(() => {
    const write = save.current
    return () => void write()
  }, [])

  // Before the first read nothing is known, so no row counts as gone.
  const { list, gone } = useMemo(() => (rows ? shownRows(rows, draft) : { list: [], gone: false }), [rows, draft])

  return (
    <Sheet open={open} onClose={onClose} title="Summaries">
      {rows && ownWordsOverCap(rows, setting) && <p className={`${css.warn} ${css.wide}`}>{OWN_OVER_CAP}</p>}
      <ul className={css.list}>
        {list.map((s) => {
          const mine = draft?.row.id === s.id ? draft : null
          return (
            <Card
              key={s.id}
              summary={s}
              setting={setting}
              draft={mine}
              gone={mine !== null && gone}
              free={draft === null}
              onEdit={() => setDraft({ row: s, text: s.text })}
              onText={(text) => setDraft((d) => d && { ...d, text })}
              onDone={() => setDraft(null)}
            />
          )
        })}
      </ul>
    </Sheet>
  )
}
