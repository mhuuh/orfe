import { describe, expect, it } from 'vitest'
import type { Note } from '../types'
import { MAX_BODY } from '../notes/rules'
import { MAX_RUN_CHARS, MAX_RUN_NOTES, lintNotes, selectForRun } from './lint'

let seq = 0
function note(over: Partial<Note> = {}): Note {
  seq += 1
  return {
    id: `n${seq}`, shelf: 'shared', path: `misc/note-${seq}-${'x'.repeat(seq % 3)}`, aliases: [], description: 'A line',
    tags: [], body: 'Some words.', protected: false, bodyHash: 'h', version: 1,
    supersedes: null, updatedAt: 1, deletedAt: null, ...over,
  }
}

describe('lintNotes', () => {
  it('finds a [[path]] with no note, and an alias counts as found', () => {
    const a = note({ id: 'a', path: 'people/mira', body: 'See [[shared/people/ghost]] and [[shared/old/place]] and [[shared/people/MIRA]].' })
    const moved = note({ id: 'm', path: 'new/place', aliases: ['shared/old/place'] })
    const found = lintNotes([a, moved])
    expect(found).toEqual([{ kind: 'broken-link', noteIds: ['a'] }])
  })

  it('reads a link with chat/ or no prefix as the note own shelf, and shared/ as shared', () => {
    const target = note({ id: 't', shelf: 'c1', path: 'todo/list' })
    const shared = note({ id: 's', shelf: 'shared', path: 'todo/list' })
    const from = note({ id: 'f', shelf: 'c1', path: 'hub', body: '[[chat/todo/list]] [[todo/list]] [[shared/todo/list]]' })
    expect(lintNotes([target, shared, from])).toEqual([])
    // chat/todo/list on a shelf that lacks it is broken, even if shared has it.
    const lone = note({ id: 'l', shelf: 'c2', path: 'hub', body: '[[chat/todo/list]]' })
    expect(lintNotes([shared, lone])).toEqual([{ kind: 'broken-link', noteIds: ['l'] }])
  })

  it('ignores links in code, and notes in Trash', () => {
    const a = note({ id: 'a', path: 'a/code', body: 'Use `[[nothing/here]]`.\n```\n[[also/nothing]]\n```' })
    const trashed = note({ id: 't', path: 'a/gone', body: '[[nothing/at/all]]', deletedAt: 5 })
    const b = note({ id: 'b', path: 'a/two', body: '[[shared/a/gone]]' })
    expect(lintNotes([a, trashed, b])).toEqual([{ kind: 'broken-link', noteIds: ['b'] }])
  })

  it('finds near-identical paths on one shelf, and not across shelves', () => {
    const a = note({ id: 'a', path: 'lists/insect' })
    const b = note({ id: 'b', path: 'lists/Insects' })
    const c = note({ id: 'c', shelf: 'c1', path: 'lists/insect' })
    const found = lintNotes([a, b, c])
    expect(found).toEqual([{ kind: 'near-duplicate', noteIds: ['a', 'b'] }])
  })

  it('catches separators, Finnish letters and a one-letter typo; spares series and short words', () => {
    const pair = (p: string, q: string): Note[] => [note({ id: 'p', path: p }), note({ id: 'q', path: q })]
    expect(lintNotes(pair('ruoka/pääsiäisleivät', 'ruoka/Pääsiäisleivät'))).toHaveLength(1)
    expect(lintNotes(pair('ruoka/my-list', 'ruoka/my_list'))).toHaveLength(1)
    expect(lintNotes(pair('ruoka/mylist', 'ruoka/my-list'))).toHaveLength(1)
    expect(lintNotes(pair('work/quarterly-report', 'work/quarterly-reprot'))).toHaveLength(0)
    expect(lintNotes(pair('work/quarterly-report', 'work/quarterly-repart'))).toHaveLength(1)
    expect(lintNotes(pair('recipes/a', 'recipes/b'))).toEqual([])
    expect(lintNotes(pair('books/chapter-1', 'books/chapter-2'))).toEqual([])
    expect(lintNotes(pair('books/chapter-10', 'books/chapter-11'))).toEqual([])
    expect(lintNotes(pair('journal/2026-1-11', 'journal/2026-11-1'))).toEqual([])
    expect(lintNotes(pair('book/part-1-2', 'book/part-12'))).toEqual([])
    expect(lintNotes(pair('w/week-1-1', 'w/week-11'))).toEqual([])
    expect(lintNotes(pair('x/bread', 'x/break'))).toEqual([])
    // Same name in two folders is not a near-duplicate.
    expect(lintNotes(pair('a/insect', 'b/insects'))).toEqual([])
  })

  it('an oversized note is a finding; a protected one is not', () => {
    const big = note({ id: 'big', path: 'a/big', body: 'x'.repeat(MAX_BODY + 1) })
    const edge = note({ id: 'edge', path: 'a/edge', body: 'x'.repeat(MAX_BODY) })
    const guarded = note({ id: 'g', path: 'a/guarded', body: 'x'.repeat(MAX_BODY + 1), protected: true })
    const trashed = note({ id: 't', path: 'a/trashed', body: 'x'.repeat(MAX_BODY + 1), deletedAt: 3 })
    expect(lintNotes([big, edge, guarded, trashed])).toEqual([{ kind: 'oversize', noteIds: ['big'] }])
  })

  it('does not flag a note too big for any run, since the finding could never clear', () => {
    const huge = note({ id: 'huge', path: 'a/huge', body: 'x'.repeat(MAX_RUN_CHARS + 1) })
    expect(lintNotes([huge])).toEqual([])
  })

  it('never names a protected note, in a duplicate or a broken link', () => {
    const a = note({ id: 'a', path: 'lists/insect', protected: true })
    const b = note({ id: 'b', path: 'lists/insects' })
    const c = note({ id: 'c', path: 'lists/hub', body: '[[nope]]', protected: true })
    expect(lintNotes([a, b, c])).toEqual([])
  })

  it('a healthy vault gives no findings', () => {
    const notes = [
      note({ id: 'a', path: 'people/mira', body: 'Friend. See [[shared/places/harbour]].' }),
      note({ id: 'b', path: 'places/harbour' }),
      note({ id: 'c', path: 'food/soup', body: 'Short.' }),
    ]
    expect(lintNotes(notes)).toEqual([])
  })

  it('a note nothing links to is not a finding', () => {
    expect(lintNotes([note({ id: 'lonely', path: 'odd/one' })])).toEqual([])
  })

  it('is the same for any input order, and quick on thousands of notes', () => {
    const many: Note[] = []
    for (let i = 0; i < 4000; i++) many.push(note({ id: `m${i}`, path: `folder${i % 4}/topic-number-${i}`, body: `[[shared/folder${i % 4}/topic-number-${i}]]` }))
    many.push(note({ id: 'd1', path: 'folder0/dupe-note' }), note({ id: 'd2', path: 'folder0/dupe-notes' }))
    const t = Date.now()
    const out = lintNotes(many)
    expect(Date.now() - t).toBeLessThan(2000)
    expect(out).toEqual([{ kind: 'near-duplicate', noteIds: ['d1', 'd2'] }])
    expect(lintNotes([...many].reverse())).toEqual(out)
  })
})

describe('selectForRun', () => {
  const flag = (...ids: string[]) => [{ kind: 'near-duplicate' as const, noteIds: ids }]

  it('takes the flagged notes first, then neighbours from the same folder', () => {
    const a = note({ id: 'a', path: 'food/soup' })
    const b = note({ id: 'b', path: 'food/soups' })
    const near = note({ id: 'near', path: 'food/stew' })
    const far = note({ id: 'far', path: 'work/plan' })
    const other = note({ id: 'other', shelf: 'c9', path: 'food/stew2' })
    const got = selectForRun(flag('a', 'b'), [far, other, near, b, a]).map((n) => n.id)
    expect(got.slice(0, 2)).toEqual(['a', 'b'])
    expect(got[2]).toBe('near')
    expect(got).not.toContain('other')
  })

  it('stays inside both limits', () => {
    const notes = Array.from({ length: 100 }, (_, i) => note({ id: `k${i}`, path: `f/n${i}`, body: 'y'.repeat(2000) }))
    const got = selectForRun(flag('k0'), notes)
    expect(got.length).toBeLessThanOrEqual(MAX_RUN_NOTES)
    expect(got.reduce((s, n) => s + n.body.length, 0)).toBeLessThanOrEqual(MAX_RUN_CHARS)
    expect(got[0].id).toBe('k0')
    const small = Array.from({ length: 100 }, (_, i) => note({ id: `s${i}`, path: `f/n${i}`, body: 'z' }))
    expect(selectForRun(flag('s0'), small)).toHaveLength(MAX_RUN_NOTES)
  })

  it('a flagged note that alone is over the char limit does not sink the run', () => {
    const huge = note({ id: 'huge', path: 'f/huge', body: 'h'.repeat(MAX_RUN_CHARS + 1) })
    const a = note({ id: 'a', path: 'f/insect' })
    const b = note({ id: 'b', path: 'f/insects' })
    const got = selectForRun([{ kind: 'oversize', noteIds: ['huge'] }, ...flag('a', 'b')], [huge, a, b]).map((n) => n.id)
    expect(got).toEqual(['a', 'b'])
  })

  it('keeps a protected neighbour as context, costing only its path, description and tags; never as flagged', () => {
    const a = note({ id: 'a', path: 'f/insect' })
    const b = note({ id: 'b', path: 'f/insects' })
    const guard = note({ id: 'g', path: 'f/guarded', protected: true, body: 'g'.repeat(MAX_RUN_CHARS * 2) })
    const got = selectForRun(flag('a', 'b', 'g'), [a, b, guard]).map((n) => n.id)
    expect(got).toEqual(['a', 'b', 'g'])
    const ctx = selectForRun(flag('a', 'b'), [a, b, guard]).find((n) => n.id === 'g')
    expect(ctx?.body).toBe('')
    expect(ctx?.bodyHash).toBe(guard.bodyHash)
    expect(guard.body).not.toBe('')
    // Even if a finding named it, it is context only: it comes after the flagged notes.
    expect(selectForRun(flag('g', 'a'), [guard, a]).map((n) => n.id)).toEqual(['a', 'g'])
  })

  it('is deterministic and gives nothing for no findings', () => {
    const notes = [note({ id: 'a', path: 'f/a1' }), note({ id: 'b', path: 'f/b1' })]
    expect(selectForRun([], notes)).toEqual([])
    const f = flag('a')
    expect(selectForRun(f, [...notes].reverse())).toEqual(selectForRun(f, notes))
  })
})
