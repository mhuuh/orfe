import { describe, expect, it } from 'vitest'
import type { Note } from '../lib/types'
import { blankLines, heldLine, placeLine } from './ReviewSheet'

function note(over: Partial<Note> = {}): Note {
  return {
    id: 'n', shelf: 'shared', path: 'a', aliases: [], description: 'Line', tags: [], body: 'Words', protected: false,
    bodyHash: 'h', version: 1, supersedes: null, updatedAt: 0, deletedAt: null, ...over,
  }
}

const plan = { lines: 2, at: { from: 1, to: 2 }, moved: false, folded: [], lostBlanks: 0, newBlanks: 0 }

describe('placeLine', () => {
  it('says where lines stay or move to', () => {
    expect(placeLine(plan)).toBe('Stays at lines 1 to 2')
    expect(placeLine({ ...plan, moved: true, at: { from: 7, to: 7 } })).toBe('Moves to line 7')
    expect(placeLine({ ...plan, at: null })).toBe('Empty. Nothing to carry over.')
  })
})

describe('blankLines', () => {
  it('says nothing when none change', () => {
    expect(blankLines(plan)).toEqual([])
  })

  it('counts blank lines that go and come', () => {
    expect(blankLines({ ...plan, lostBlanks: 1 })).toEqual(['1 blank line goes'])
    expect(blankLines({ ...plan, lostBlanks: 2, newBlanks: 3 })).toEqual(['2 blank lines go', '3 blank lines come in'])
  })
})

describe('heldLine', () => {
  const poem = note({ id: 'p', path: 'poems/copy', body: 'One\nTwo' })

  it('names the note that holds a copy whole', () => {
    const book = note({ id: 'b', path: 'poems/book-of-river', body: 'Title\nOne\nTwo\nEnd' })
    expect(heldLine(poem, [poem, book], ['p'])).toBe('Held whole in "Book of river".')
  })

  it('says so when no note holds it', () => {
    const near = note({ id: 'b', body: 'One\nThree\nTwo' })
    expect(heldLine(poem, [poem, near], ['p'])).toBe('No other note holds all of these lines.')
  })

  it('does not count a note that waits for the same delete', () => {
    const twin = note({ id: 't', body: poem.body })
    expect(heldLine(poem, [poem, twin], ['p', 't'])).toBe('No other note holds all of these lines.')
  })

  it('names no note from the shelf of another chat', () => {
    const mine = note({ id: 'p', shelf: 'chat-a', body: 'One' })
    const other = note({ id: 'o', shelf: 'chat-b', path: 'private', body: 'One' })
    const same = note({ id: 's', shelf: 'chat-a', path: 'mine-too', body: 'One' })
    const shared = note({ id: 'h', shelf: 'shared', path: 'for-all', body: 'One' })
    expect(heldLine(mine, [mine, other], ['p'])).toBe('No other note holds all of these lines.')
    expect(heldLine(mine, [mine, other, same], ['p'])).toBe('Held whole in "Mine too".')
    expect(heldLine(mine, [mine, other, shared], ['p'])).toBe('Held whole in "For all".')
  })

  it('says when a note is empty', () => {
    expect(heldLine(note({ body: ' \n' }), [], ['n'])).toBe('This note is empty.')
  })
})
