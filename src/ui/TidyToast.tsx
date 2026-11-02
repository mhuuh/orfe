import { useCallback, useEffect } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { noteName } from '../lib/notes/rules'
import { notes, type RevertReport } from '../lib/notes/store'
import { storage } from '../lib/storage'
import { claimTidyLine, undoTidyRun } from '../lib/tidy/run'
import { useToast } from './Toast'
import { noteCount } from './Vault'

/** Up to this many notes are named. More are counted. */
const MAX_NAMES = 2

/** What an Undo did, and what stayed. `names`: the notes in `kept`. */
export function undoLine({ undone, kept }: RevertReport, names: string[]): string {
  if (undone.length === 0 && kept.length === 0) return 'Nothing to undo.'
  const back = undone.length > 0 ? `Put back ${noteCount(undone.length)}.` : 'Nothing went back.'
  if (kept.length === 0) return back
  const who = kept.length <= MAX_NAMES ? names.join(' and ') : noteCount(kept.length)
  const verb = kept.length === 1 ? 'stays as it is: it' : 'stay as they are: they'
  return `${back} ${who} ${verb} changed later.`
}

/** Runs an Undo and says how it went. A second tap finds nothing to do and says nothing. */
export function useUndoTidy(): (runId: string) => void {
  const { show } = useToast()
  return useCallback(
    (runId) => {
      const undo = async (): Promise<void> => {
        const report = await undoTidyRun(runId)
        if (!report) return
        const kept = await Promise.all(report.kept.map((id) => notes.get(id)))
        show(undoLine(report, kept.map((n) => (n ? noteName(n.path) : 'A note'))))
      }
      undo().catch((e: unknown) => {
        console.error(e)
        show("Couldn't undo the tidy.")
      })
    },
    [show],
  )
}

/** The "Tidied 3 notes" toast, once per run, when the app is in view. */
export function TidyToast() {
  const { show } = useToast()
  const undo = useUndoTidy()
  const run = useLiveQuery(async () => (await storage.getSettings()).lastTidyRun, [])
  const unseen = run && !run.shown ? `${run.runId}:${run.count}` : null

  useEffect(() => {
    if (!unseen) return
    const look = () => {
      if (document.visibilityState !== 'visible') return
      claimTidyLine()
        .then((line) => {
          if (line) show(`Tidied ${noteCount(line.count)}`, { label: 'Undo', run: () => undo(line.runId) })
        })
        .catch((e: unknown) => console.error(e))
    }
    look()
    document.addEventListener('visibilitychange', look)
    return () => document.removeEventListener('visibilitychange', look)
  }, [unseen, show, undo])

  return null
}
