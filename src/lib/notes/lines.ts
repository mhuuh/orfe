/** Line checks for a merge. Pure, so the store and a tidy run can both use them. */

/** Stands for a run of blank lines between two lines of a text. */
const BREAK = null
type Token = string | typeof BREAK

interface Parsed {
  /** The non-empty lines, with one BREAK for each run of blank lines between them. */
  tokens: Token[]
  /** Where each token starts in the text, as a line number from 1. */
  lines: number[]
  /** How many lines each token takes. Only a BREAK can take more than one. */
  sizes: number[]
}

function parse(text: string): Parsed {
  const out: Parsed = { tokens: [], lines: [], sizes: [] }
  const add = (token: Token, line: number): void => {
    out.tokens.push(token)
    out.lines.push(line)
    out.sizes.push(1)
  }
  text.split(/\r?\n/).forEach((line, i) => {
    if (line.trim() !== '') add(line, i + 1)
    else if (out.tokens.length > 0 && out.tokens.at(-1) === BREAK) out.sizes[out.sizes.length - 1]++
    else if (out.tokens.length > 0) add(BREAK, i + 1)
  })
  if (out.tokens.at(-1) === BREAK) {
    out.tokens.pop()
    out.lines.pop()
    out.sizes.pop()
  }
  return out
}

/** Each place where `part` stands inside `whole` as one unbroken run. */
function placesOf(part: Token[], whole: Token[]): number[] {
  const places: number[] = []
  for (let from = 0; from + part.length <= whole.length; from++) {
    if (part.every((t, i) => t === whole[from + i])) places.push(from)
  }
  return places
}

/**
 * This is what holds a merge to Mikael's rule, that tidying may only reorganise. The prompt only
 * asks. Lines match exact to the character, so a changed space or accent fails, and a failed
 * merge is dropped. Both ways must hold:
 * - Each source stands in `merged` as one unbroken run, its stanza breaks too. So a poem can't be
 *   reordered, cut, or zipped with another note. Two runs may overlap, so a line that ends one
 *   source and starts the next may stand once, and two copies of a note may stand once.
 * - Each non-empty line of `merged` comes from a source, no more often than its total across
 *   them. So a merge adds nothing: no heading, no summary, no planted line.
 * The store checks it again at apply time, on the current text: a note can change.
 */
export function holdsEveryLine(merged: string, sources: string[]): boolean {
  const tokens = parse(merged).tokens
  const each = sources.map((s) => parse(s).tokens)
  if (!each.every((s) => placesOf(s, tokens).length > 0)) return false
  const left = new Map<string, number>()
  for (const t of each.flat()) if (t !== BREAK) left.set(t, (left.get(t) ?? 0) + 1)
  return tokens.every((t) => {
    if (t === BREAK) return true
    const n = left.get(t) ?? 0
    left.set(t, n - 1)
    return n > 0
  })
}

/** Whether `whole` holds all of `part` as one unbroken run. An empty `part` counts as held by nothing. */
export function holdsWhole(part: string, whole: string): boolean {
  const tokens = parse(part).tokens
  return tokens.length > 0 && placesOf(tokens, parse(whole).tokens).length > 0
}

/** What a merge does to one source note. */
export interface SourcePlan {
  /** Its lines with words in them. */
  lines: number
  /** Where they stand in the merged text, as line numbers from 1. Null: the note has no words. */
  at: { from: number; to: number } | null
  /** They started on another line number. */
  moved: boolean
  /** Lines that stand once, for this note and one before it in the list. */
  folded: string[]
  /** Blank lines inside the note that the merge left out. */
  lostBlanks: number
  /** Blank lines that the merge added inside the note. */
  newBlanks: number
}

export interface MergePlan {
  sources: SourcePlan[]
  /** Merged lines that no source's run covers. The check allows them, within a line's total. */
  repeated: string[]
}

/**
 * What goes where, per source, for a merge that passes `holdsEveryLine`. Null: it does not pass.
 * The check lets a run of blank lines change length, and this is where that shows. Blank lines at
 * the very start or end of a note don't show on the page, so they don't count.
 */
export function mergePlan(merged: string, sources: string[]): MergePlan | null {
  if (!holdsEveryLine(merged, sources)) return null
  const whole = parse(merged)
  const covered = new Set<number>()
  const plans = sources.map((text): SourcePlan => {
    const source = parse(text)
    const plan: SourcePlan = { lines: 0, at: null, moved: false, folded: [], lostBlanks: 0, newBlanks: 0 }
    if (source.tokens.length === 0) return plan
    // The run that overlaps the notes before it the least, so a second copy shows as a copy only if it is one.
    const overlap = (from: number): number => source.tokens.filter((t, i) => t !== BREAK && covered.has(from + i)).length
    const from = placesOf(source.tokens, whole.tokens).reduce((best, p) => (overlap(p) < overlap(best) ? p : best))
    source.tokens.forEach((t, i) => {
      if (t === BREAK) {
        const change = whole.sizes[from + i] - source.sizes[i]
        plan.lostBlanks += Math.max(0, -change)
        plan.newBlanks += Math.max(0, change)
        return
      }
      plan.lines++
      if (covered.has(from + i)) plan.folded.push(t)
      covered.add(from + i)
    })
    plan.at = { from: whole.lines[from], to: whole.lines[from + source.tokens.length - 1] }
    plan.moved = whole.lines[from] !== source.lines[0]
    return plan
  })
  const repeated = whole.tokens.flatMap((t, i) => (t === BREAK || covered.has(i) ? [] : [t]))
  return { sources: plans, repeated }
}
