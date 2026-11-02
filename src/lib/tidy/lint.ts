import type { Note } from '../types'
import { MAX_BODY, MIN_TYPO_LETTERS, digits, distance, normalisePath, shelfOf, stem } from '../notes/rules'

/** Most notes a tidy run sees. */
export const MAX_RUN_NOTES = 30
/** Most characters a tidy run sees. */
export const MAX_RUN_CHARS = 24000

export interface Finding {
  kind: 'broken-link' | 'oversize' | 'near-duplicate'
  noteIds: string[]
}

const lower = (s: string): string => s.toLowerCase()
const place = (n: Pick<Note, 'shelf' | 'path'>): string => `${n.shelf}/${n.path}`
const byPlace = (a: Note, b: Note): number => (place(a) < place(b) ? -1 : place(a) > place(b) ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

const LINK = /\[\[([^[\]\n]+)\]\]/g
const CODE = /```[\s\S]*?```|`[^`\n]*`/g

/**
 * Where a [[link]] points, in the form the lookup keys use: '<shelf>/<path>', lower case.
 * It follows the store: 'shared/x' is the shared shelf, 'chat/x' the note's own shelf. A link
 * with neither prefix also reads as the note's own shelf. Null: not a usable path.
 */
function target(link: string, from: Note): string | null {
  const at = shelfOf(link, from.shelf)
  if (at) return lower(`${at.shelf}/${at.path}`)
  const bare = normalisePath(link)
  if (bare === '' || bare.split('/').includes('..') || /^(shared|chat)(\/|$)/i.test(bare)) return null
  return lower(`${from.shelf}/${bare}`)
}

/** Live notes that hold a [[link]] to a place where no live note is, as its path or an old path. */
function brokenLinks(notes: Note[]): Finding[] {
  const found = new Set<string>()
  for (const n of notes) {
    found.add(lower(place(n)))
    for (const a of n.aliases) found.add(lower(a))
  }
  const out: Finding[] = []
  for (const n of notes) {
    if (n.protected) continue
    const links = n.body.replace(CODE, '').matchAll(LINK)
    for (const [, link] of links) {
      const key = target(link, n)
      if (key !== null && !found.has(key)) {
        out.push({ kind: 'broken-link', noteIds: [n.id] })
        break
      }
    }
  }
  return out
}

/** A last path part with case, separators and a final plural 's' taken out. */
const keyOf = (last: string): string => stem(lower(last).replace(/[-_\s]/g, ''))

/** Most notes in one bucket that the typo pass compares pair by pair. */
const MAX_BUCKET = 100

/**
 * Near-identical paths: same shelf, same folder, and a last part that is the same after
 * lower-casing, dropping '-', '_' and spaces and one final plural 's' ('insect', 'Insects',
 * 'my-list', 'mylist'), or one letter apart from 8 letters up, like the store's nearMatch.
 * Paths whose numbers differ never match: the digit groups of the written last part must be equal
 * ('chapter-1' and 'chapter-2', '2026-1-11' and '2026-11-1', 'part-1-2' and 'part-12').
 *
 * Cost: notes are first grouped by shelf and folder, then by key. Equal keys cost one map lookup
 * each. The typo pass only compares keys that share their first 4 or last 4 letters and their
 * numbers (one edit cannot touch both ends of a word of 8 letters or more), so it is close to
 * linear in practice. A bucket over MAX_BUCKET notes is skipped, which bounds the worst case.
 * It never compares every pair in the vault.
 */
function nearDuplicates(notes: Note[]): Finding[] {
  const folders = new Map<string, Note[]>()
  for (const n of notes) {
    const cut = n.path.lastIndexOf('/')
    const folder = `${n.shelf}\0${lower(n.path.slice(0, cut + 1))}`
    const list = folders.get(folder)
    if (list) list.push(n)
    else folders.set(folder, [n])
  }
  const out: Finding[] = []
  for (const list of folders.values()) {
    if (list.length < 2) continue
    const lasts = list.map((n) => n.path.slice(n.path.lastIndexOf('/') + 1))
    const nums = lasts.map((l) => digits(l))
    const keys = lasts.map(keyOf)
    const parent = list.map((_, i) => i)
    const root = (i: number): number => {
      while (parent[i] !== i) i = parent[i] = parent[parent[i]]
      return i
    }
    const join = (i: number, j: number): void => {
      parent[root(i)] = root(j)
    }

    const same = new Map<string, number>()
    keys.forEach((k, i) => {
      const id = `${k}|${nums[i]}`
      const first = same.get(id)
      if (first === undefined) same.set(id, i)
      else join(first, i)
    })

    const buckets = new Map<string, number[]>()
    const add = (b: string, i: number): void => {
      const list = buckets.get(b)
      if (list) list.push(i)
      else buckets.set(b, [i])
    }
    keys.forEach((k, i) => {
      if (k.length < MIN_TYPO_LETTERS) return
      const d = nums[i]
      add(`s${k.slice(0, 4)}|${d}`, i)
      add(`e${k.slice(-4)}|${d}`, i)
    })
    for (const b of buckets.values()) {
      if (b.length < 2 || b.length > MAX_BUCKET) continue
      for (let x = 0; x < b.length; x++) {
        for (let y = x + 1; y < b.length; y++) {
          const i = b[x]
          const j = b[y]
          if (keys[i] !== keys[j] && Math.abs(keys[i].length - keys[j].length) <= 1 && distance(keys[i], keys[j]) <= 1) join(i, j)
        }
      }
    }

    const groups = new Map<number, string[]>()
    list.forEach((n, i) => {
      const r = root(i)
      const g = groups.get(r)
      if (g) g.push(n.id)
      else groups.set(r, [n.id])
    })
    for (const ids of groups.values()) {
      if (ids.length > 1) out.push({ kind: 'near-duplicate', noteIds: ids.sort() })
    }
  }
  return out
}

/**
 * The free check: broken links, oversized notes and near-identical paths. No model call, no
 * writes. Notes in Trash are skipped. A protected note is never named, because a run may not
 * change it. An oversize note is one over MAX_BODY, the cap a model has when it writes.
 * Known gap: a note too big for any run (over MAX_RUN_CHARS) is not flagged. A run could never
 * take it in, so the finding could never clear and would wake a paid run again and again.
 * The order of the result does not depend on the order of the input.
 */
export function lintNotes(notes: Note[]): Finding[] {
  const live = notes.filter((n) => n.deletedAt === null).sort(byPlace)
  const open = live.filter((n) => !n.protected)
  const oversize: Finding[] = open.filter((n) => n.body.length > MAX_BODY && costOf(n) <= MAX_RUN_CHARS).map((n) => ({ kind: 'oversize', noteIds: [n.id] }))
  const dupes = nearDuplicates(open).sort((a, b) => (a.noteIds[0] < b.noteIds[0] ? -1 : 1))
  return [...brokenLinks(live), ...oversize, ...dupes]
}

/** What a run reads of a note. A protected note gives its path, description and tags, never its body. */
const costOf = (n: Note): number =>
  n.protected ? n.path.length + n.description.length + n.tags.join(' ').length : n.path.length + n.description.length + n.tags.join(' ').length + n.body.length

const dirParts = (n: Note): string[] => lower(n.path).split('/').slice(0, -1)

/** Leading folders two notes share. */
function shared(a: string[], b: string[]): number {
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  return i
}

/**
 * The notes a run reads: the flagged notes first, in the order of the findings, then their
 * closest neighbours on the same shelf. Closest means the most shared leading folders, then the
 * least difference in depth, then path order. Stops at MAX_RUN_NOTES notes or MAX_RUN_CHARS
 * characters. A note that does not fit is skipped and the next one is tried, so one huge flagged
 * note never sinks the run. Notes in Trash and protected notes are never flagged; a protected
 * note may come as context after the flagged ones, with its body emptied (its bodyHash stays
 * for the check after a run), at the cost of its metadata only.
 * Cost: one pass over the notes for each distinct flagged folder.
 */
export function selectForRun(findings: Finding[], notes: Note[]): Note[] {
  const live = notes.filter((n) => n.deletedAt === null).sort(byPlace)
  const byId = new Map(live.map((n) => [n.id, n]))
  const flagged: Note[] = []
  const seen = new Set<string>()
  for (const f of findings) {
    for (const id of f.noteIds) {
      const n = byId.get(id)
      if (n && !n.protected && !seen.has(id)) {
        seen.add(id)
        flagged.push(n)
      }
    }
  }
  if (flagged.length === 0) return []

  const picked: Note[] = []
  let chars = 0
  const take = (n: Note): void => {
    const cost = costOf(n)
    if (picked.length >= MAX_RUN_NOTES || chars + cost > MAX_RUN_CHARS) return
    picked.push(n.protected ? { ...n, body: '' } : n)
    chars += cost
  }
  for (const n of flagged) take(n)

  const homes = new Map<string, string[]>()
  for (const n of flagged) homes.set(`${n.shelf}\0${dirParts(n).join('/')}`, dirParts(n))
  const near: { n: Note; common: number; gap: number }[] = []
  for (const n of live) {
    if (seen.has(n.id)) continue
    const mine = dirParts(n)
    let best: { common: number; gap: number } | null = null
    for (const [home, parts] of homes) {
      if (!home.startsWith(`${n.shelf}\0`)) continue
      const common = shared(mine, parts)
      const gap = Math.abs(mine.length - parts.length)
      if (!best || common > best.common || (common === best.common && gap < best.gap)) best = { common, gap }
    }
    if (best) near.push({ n, ...best })
  }
  near.sort((a, b) => b.common - a.common || a.gap - b.gap || byPlace(a.n, b.n))
  for (const { n } of near) take(n)
  return picked
}
