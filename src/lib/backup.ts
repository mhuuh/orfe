import { db } from './db'
import { backfillSoon, isAnyGenerating } from './send'
import { storage } from './storage'
import type { Settings } from './types'

const FORMAT = 'orfe-backup'
const VERSION = 1
const DAY = 86_400_000
/** Tables that rebuild by themselves. */
const SKIP = new Set(['cache', 'searchDocs'])
/** Settings fields that belong to this phone. A file never sets or reads them. */
const LOCAL_ONLY = ['key', 'nanoKey', 'lastBackupAt', 'lastTidyAt', 'lastTidyRun', 'lastTidyResult'] as const

interface BackupFile {
  format: typeof FORMAT
  version: number
  exportedAt: number
  tables: Record<string, unknown[]>
}

const kept = () => db.tables.filter((t) => !SKIP.has(t.name))

/** Strips the fields that must stay on this phone from a settings row. */
function scrub(row: unknown): unknown {
  const r = row as { value?: Record<string, unknown> }
  if (!r?.value || typeof r.value !== 'object') return row
  const value = { ...r.value }
  for (const f of LOCAL_ONLY) delete value[f]
  return { ...r, value }
}

/** Walks `db.tables`, so a table added later is in the file with no change here. Never writes the key. */
export async function exportBackup(): Promise<Blob> {
  const tables: Record<string, unknown[]> = {}
  // One read transaction, so a reply or a summary pass can't land between two tables.
  await db.transaction('r', kept(), async () => {
    for (const t of kept()) {
      const rows = await t.toArray()
      tables[t.name] = t.name === 'settings' ? rows.map(scrub) : rows
    }
  })
  const file: BackupFile = { format: FORMAT, version: VERSION, exportedAt: Date.now(), tables }
  return new Blob([JSON.stringify(file)], { type: 'application/json' })
}

async function parse(file: Blob): Promise<BackupFile> {
  let data: unknown
  try {
    data = JSON.parse(await file.text())
  } catch {
    throw new Error('This file is not an ORFE backup.')
  }
  const f = data as Partial<BackupFile> | null
  if (f?.format !== FORMAT || typeof f.version !== 'number' || !f.tables || typeof f.tables !== 'object') {
    throw new Error('This file is not an ORFE backup.')
  }
  if (f.version > VERSION) throw new Error('This backup is from a newer version of ORFE.')
  const names = new Set(kept().map((t) => t.name))
  if (!Object.keys(f.tables).some((n) => names.has(n))) throw new Error('This backup has no data ORFE knows.')
  return f as BackupFile
}

/**
 * Merge only adds. It writes the rows whose id is not on this phone, and a row the phone has stays
 * as it is, because the file's copy is older and messages have no history to go back to. Settings on
 * the phone stay too.
 * Replace makes each table in the file match it; tables the file lacks stay. Both keep this phone's key. `added` counts the rows written.
 * Refused while a reply runs: a Replace would take its message away, and a reply that waits for an OK would then hang.
 */
export async function importBackup(file: Blob, mode: 'merge' | 'replace'): Promise<{ added: number }> {
  if (isAnyGenerating()) throw new Error('Wait for the reply to finish, then restore.')
  const data = await parse(file)
  const tables = kept()
  const result = await db.transaction('rw', tables, async () => {
    const own = await storage.getSettings()
    let added = 0
    for (const t of tables) {
      const rows = data.tables[t.name]
      if (t.name === 'settings') {
        if (mode !== 'replace' || !Array.isArray(rows)) continue
        // Rows are keyed by `k`; what belongs to this phone goes back in after the swap.
        await t.clear()
        await t.bulkPut(rows)
        await storage.setSettings(Object.fromEntries(LOCAL_ONLY.map((f) => [f, own[f]])))
        continue
      }
      // A table the file does not have (an older backup) is left as it is, even on replace.
      if (!Array.isArray(rows)) continue
      if (mode === 'replace') await t.clear()
      if (rows.length === 0) continue
      const keyPath = t.schema.primKey.keyPath as string
      let fresh = rows
      if (mode === 'merge') {
        const have = await t.bulkGet(rows.map((r) => (r as Record<string, unknown>)[keyPath] as string))
        fresh = rows.filter((_, i) => have[i] === undefined)
      }
      added += fresh.length
      await t.bulkPut(fresh)
    }
    return { added }
  })
  // The term index is not in the file. A pass rebuilds what the restore changed.
  backfillSoon()
  return result
}

export const backupFileName = (now = Date.now()) => `orfe-backup-${new Date(now).toISOString().slice(0, 10)}.json`

/**
 * Hands the file to the share sheet when the browser can share files, else downloads it.
 * False if the user closed the share sheet.
 */
export async function shareBackup(blob: Blob, name = backupFileName()): Promise<boolean> {
  const file = new File([blob], name, { type: 'application/json' })
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: name })
      return true
    } catch (e) {
      if ((e as Error).name === 'AbortError') return false
      // Share failed for another reason: fall through to the download.
    }
  }
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
  return true
}

/** Asks the browser not to evict our data. True if it will keep it. */
export async function requestPersist(): Promise<boolean> {
  try {
    if (await navigator.storage?.persisted?.()) return true
    return (await navigator.storage?.persist?.()) ?? false
  } catch {
    return false
  }
}

/** True when the last backup is over 14 days old (or none) and something changed since. */
export function backupDue(s: Pick<Settings, 'lastBackupAt'>, lastChange: number, now: number): boolean {
  const last = s.lastBackupAt ?? 0
  return now - last > 14 * DAY && lastChange > last
}
