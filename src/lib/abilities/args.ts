import { safeCut } from '../notes/rules'

export type Args = Record<string, unknown>

export const asArgs = (a: unknown): Args => (typeof a === 'object' && a !== null && !Array.isArray(a) ? (a as Args) : {})

/** A non-blank string. Text that may be empty, like a body, is read with `raw`. */
export const word = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined)
export const raw = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

// Weak models send "3" for 3, "true" for true, and "a, b" for a list.
export const num = (v: unknown): number | undefined => {
  if (typeof v === 'number') return v
  return typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : undefined
}
export const flag = (v: unknown): true | undefined => (v === true || v === 'true' ? true : undefined)
/** Nothing usable counts as left out, so a model can't wipe a note's tags. Clearing them is Mikael's. */
export const list = (v: unknown): string[] | undefined => {
  const items: unknown[] = typeof v === 'string' ? v.split(',') : Array.isArray(v) ? v : []
  const tags = items.flatMap((t) => (typeof t === 'string' && t.trim() !== '' ? [t.trim()] : []))
  return tags.length > 0 ? tags : undefined
}

/** Tags a model may give at one time, and the length of each. Tool calls and tidy runs follow the same rule. */
export const MAX_TAGS = 8
export const MAX_TAG_CHARS = 40
export const goodTags = (tags: string[]): boolean =>
  tags.length <= MAX_TAGS && tags.every((t) => t !== '' && t.length <= MAX_TAG_CHARS && !/\p{Cc}/u.test(t))

/** Splits at line ends. A line longer than a page is cut, so every page fits and each is reachable. */
export function paginate(lines: string[], chars: number): string[] {
  const pages: string[] = []
  let page = ''
  for (const line of lines) {
    let rest = line
    do {
      const piece = safeCut(rest, chars)
      rest = rest.slice(piece.length)
      if (page !== '' && page.length + 1 + piece.length > chars) {
        pages.push(page)
        page = ''
      }
      page = page === '' ? piece : `${page}\n${piece}`
    } while (rest !== '')
  }
  return [...pages, page]
}
