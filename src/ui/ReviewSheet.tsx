import { useMemo, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { renderMarkdown } from '../lib/markdown'
import { holdsWhole, mergePlan, type SourcePlan } from '../lib/notes/lines'
import { noteName } from '../lib/notes/rules'
import { notes, YOU } from '../lib/notes/store'
import { storage } from '../lib/storage'
import type { Note, Proposal } from '../lib/types'
import { Sheet } from './Sheet'
import { useUndoTidy } from './TidyToast'
import { useToast } from './Toast'
import { noteCount, plainRefusal } from './Vault'
import css from './ReviewSheet.module.css'

interface Props {
  open: boolean
  onClose: () => void
}

/** `rows` follow `noteIds`. A note that has gone is undefined. */
interface Card {
  proposal: Proposal
  rows: (Note | undefined)[]
}

const lines = (n: number): string => `${n} ${n === 1 ? 'line' : 'lines'}`

/** Where a note's lines go. */
export function placeLine({ at, moved }: SourcePlan): string {
  if (!at) return 'Empty. Nothing to carry over.'
  const span = at.from === at.to ? `line ${at.from}` : `lines ${at.from} to ${at.to}`
  return `${moved ? 'Moves to' : 'Stays at'} ${span}`
}

/** The blank lines that come and go inside a note. Empty: none. */
export function blankLines({ lostBlanks, newBlanks }: SourcePlan): string[] {
  const out: string[] = []
  if (lostBlanks > 0) out.push(`${lostBlanks} blank ${lostBlanks === 1 ? 'line goes' : 'lines go'}`)
  if (newBlanks > 0) out.push(`${newBlanks} blank ${newBlanks === 1 ? 'line comes in' : 'lines come in'}`)
  return out
}

/** What a delete card says about where the words stay, from the text as it is now. */
export function heldLine(note: Note, all: Note[], ids: string[]): string {
  if (note.body.trim() === '') return 'This note is empty.'
  // Another chat's shelf is private to it, so a card here does not name its notes.
  const seen = all.filter((n) => n.shelf === 'shared' || n.shelf === note.shelf)
  const holder = seen.find((n) => !ids.includes(n.id) && holdsWhole(note.body, n.body))
  return holder ? `Held whole in "${noteName(holder.path)}".` : 'No other note holds all of these lines.'
}

const quoted = (rows: (Note | undefined)[]): string[] => rows.map((n) => (n ? `"${noteName(n.path)}"` : 'A note'))

/** 'a', 'a and b', 'a, b and c'. */
const listed = (words: string[]): string => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`)

function Lines({ items }: { items: string[] }) {
  return (
    <ul className={css.lines}>
      {items.map((line, i) => (
        <li key={i}>{line}</li>
      ))}
    </ul>
  )
}

function Diff({ proposal, rows }: Card) {
  const merged = proposal.mergedBody ?? ''
  const plan = useMemo(() => (rows.every(Boolean) ? mergePlan(merged, rows.map((n) => (n as Note).body)) : null), [merged, rows])
  const html = useMemo(() => renderMarkdown(merged), [merged])
  return (
    <div className={css.diff}>
      {plan ? (
        <>
          {plan.sources.map((s, i) => (
            <section key={rows[i]?.id ?? i} className={css.source}>
              <div className={css.name}>{noteName(rows[i]?.path ?? '')}</div>
              <div className={css.mono}>{placeLine(s)}</div>
              {blankLines(s).map((line) => (
                <div key={line} className={css.mono}>
                  {line}
                </div>
              ))}
              {s.folded.length > 0 && (
                <>
                  <div className={css.mono}>{lines(s.folded.length)} {s.folded.length === 1 ? 'stands' : 'stand'} once, with a note above:</div>
                  <Lines items={s.folded} />
                </>
              )}
            </section>
          ))}
          {plan.repeated.length > 0 && (
            <section className={css.source}>
              <div className={css.mono}>Repeated in the merged note:</div>
              <Lines items={plan.repeated} />
            </section>
          )}
        </>
      ) : (
        <p className={css.why}>These notes changed. This merge can no longer apply.</p>
      )}
      <div className={css.mono}>Merged note</div>
      {/* Model text. It goes through the same sanitiser as a note body. */}
      <div className={css.body} dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  )
}

function ProposalCard({ card, all }: { card: Card; all: Note[] }) {
  const { proposal: p, rows } = card
  const [working, setWorking] = useState(false)
  const [diff, setDiff] = useState(false)
  const toast = useToast()
  const merge = p.kind === 'merge'
  const many = p.noteIds.length
  const two = many === 2

  const restoreAll = async () => {
    for (const id of p.noteIds) {
      const r = await notes.restore(id, YOU)
      if ('refused' in r) toast.show(plainRefusal(r.refused))
    }
  }

  const apply = async () => {
    setWorking(true)
    try {
      const r = await notes.applyProposal(p.id)
      if ('refused' in r) toast.show(r.refused)
      else if (merge) toast.show(`Merged into ${noteName(r.ok.path)}. History holds the originals.`)
      else {
        const run = () => {
          restoreAll().catch((e: unknown) => {
            console.error(e)
            toast.show("Couldn't restore the note.")
          })
        }
        toast.show(many === 1 ? 'Note deleted' : `${noteCount(many)} deleted`, { label: 'Undo', run })
      }
    } catch (e) {
      console.error(e)
      toast.show("Couldn't do that.")
    } finally {
      setWorking(false)
    }
  }

  const keep = () => {
    notes.dismissProposal(p.id).catch((e: unknown) => {
      console.error(e)
      toast.show("Couldn't do that.")
    })
  }

  const title = merge ? `Merge ${two ? 'two' : many} notes?` : many === 1 ? 'Delete a note?' : `Delete ${many} notes?`
  const after = merge ? ` The merged note keeps ${two ? 'both' : 'all'} versions in History.` : ''

  return (
    <li className={css.card}>
      <div className={css.ask}>{title}</div>
      {/* `reason` and `path` are model text. They stay plain text. */}
      <p className={css.why}>
        {listed(quoted(rows))}. {p.reason}
        {after}
      </p>
      {merge && <div className={css.mono}>Goes to {p.path}</div>}
      {!merge &&
        rows.map((n, i) =>
          n ? (
            <div key={n.id} className={css.mono}>
              {many > 1 && `${quoted([n])[0]}: `}
              {heldLine(n, all, p.noteIds)}
            </div>
          ) : (
            <div key={i} className={css.mono}>
              A note is gone.
            </div>
          ),
        )}
      {diff && <Diff proposal={p} rows={rows} />}
      <div className={css.buttons}>
        <button className={css.go} disabled={working} onClick={() => void apply()}>
          {merge ? 'Merge' : 'Delete'}
        </button>
        {merge && (
          <button className={css.btn} aria-expanded={diff} onClick={() => setDiff((d) => !d)}>
            See diff
          </button>
        )}
        <button className={css.btn} disabled={working} onClick={keep}>
          {!merge ? 'Keep' : two ? 'Keep both' : 'Keep all'}
        </button>
      </div>
    </li>
  )
}

function Body({ onBack }: { onBack: () => void }) {
  const undo = useUndoTidy()
  const data = useLiveQuery(async () => {
    const [proposals, all, settings] = await Promise.all([notes.proposals(), notes.all(), storage.getSettings()])
    const cards = await Promise.all(proposals.map(async (proposal) => ({ proposal, rows: await Promise.all(proposal.noteIds.map(notes.get)) })))
    return { cards, all, run: settings.lastTidyRun }
  }, [])
  if (!data) return null
  const { cards, all, run } = data
  return (
    <div className={css.page}>
      <header className={css.head}>
        <button className={css.back} onClick={onBack} aria-label="Back">
          <span aria-hidden="true">‹</span>
        </button>
        <h2 className={css.title}>To review</h2>
      </header>
      <div className={css.content}>
        {cards.length === 0 && <p className={css.why}>Nothing to review.</p>}
        <ul className={css.cards}>
          {cards.map((card) => (
            <ProposalCard key={card.proposal.id} card={card} all={all} />
          ))}
        </ul>
        {run?.shown && (
          <div className={css.done}>
            <span>Done on their own, with undo: {noteCount(run.count)}.</span>
            <button className={css.undo} aria-label="Undo the tidy run" onClick={() => undo(run.runId)}>
              Undo
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

/** Merges and deletes wait here for a tap. Mikael can ignore this list forever. Nothing here takes typing. */
export function ReviewSheet({ open, onClose }: Props) {
  return (
    <Sheet open={open} onClose={onClose} title="To review" side="full" tone="bg">
      <Body onBack={onClose} />
    </Sheet>
  )
}
