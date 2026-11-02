import { describe, expect, it } from 'vitest'
import { holdsEveryLine, holdsWhole, mergePlan } from './lines'

describe('holdsWhole', () => {
  it('finds a copy inside a longer note, stanza break included', () => {
    expect(holdsWhole('one\ntwo\n\nthree', 'Title\none\ntwo\n\nthree\nEnd')).toBe(true)
  })

  it('wants one unbroken run', () => {
    expect(holdsWhole('one\ntwo', 'one\nX\ntwo')).toBe(false)
    expect(holdsWhole('one\n\ntwo', 'one\ntwo')).toBe(false)
  })

  it('an empty note is held nowhere, or every note would hold it', () => {
    expect(holdsWhole('', 'anything')).toBe(false)
    expect(holdsWhole('  \n ', 'anything')).toBe(false)
  })
})

describe('mergePlan', () => {
  it('is null when the line check fails', () => {
    expect(mergePlan('a\nb\nadded', ['a', 'b'])).toBeNull()
    expect(mergePlan('b\na', ['a\nb'])).toBeNull()
  })

  it('says a first note stays and a second moves', () => {
    const plan = mergePlan('a\nb\n\nc\nd', ['a\nb', 'c\nd'])
    expect(plan?.sources).toEqual([
      { lines: 2, at: { from: 1, to: 2 }, moved: false, folded: [], lostBlanks: 0, newBlanks: 0 },
      { lines: 2, at: { from: 4, to: 5 }, moved: true, folded: [], lostBlanks: 0, newBlanks: 0 },
    ])
    expect(plan?.repeated).toEqual([])
  })

  it('shows a whole note that moved down past another', () => {
    const plan = mergePlan('c\nd\n\na\nb', ['a\nb', 'c\nd'])
    expect(plan?.sources[0]).toMatchObject({ at: { from: 4, to: 5 }, moved: true })
    expect(plan?.sources[1]).toMatchObject({ at: { from: 1, to: 2 }, moved: false })
  })

  it('shows lines that stand once for two notes', () => {
    const plan = mergePlan('a\nb\nc', ['a\nb', 'b\nc'])
    expect(plan?.sources[0].folded).toEqual([])
    expect(plan?.sources[1].folded).toEqual(['b'])
  })

  it('shows a whole copy folded into the first note', () => {
    const plan = mergePlan('a\nb', ['a\nb', 'a\nb'])
    expect(plan?.sources[1]).toMatchObject({ lines: 2, folded: ['a', 'b'], at: { from: 1, to: 2 } })
  })

  it('puts a second copy on its own run when the merge holds one, so nothing reads as folded', () => {
    const plan = mergePlan('a\nb\n\na\nb', ['a\nb', 'a\nb'])
    expect(plan?.sources[1]).toMatchObject({ at: { from: 4, to: 5 }, folded: [] })
    expect(plan?.repeated).toEqual([])
  })

  it('counts lost blank lines and new ones inside a note', () => {
    const lost = mergePlan('a\n\nb', ['a\n\n\n\nb'])
    expect(lost?.sources[0]).toMatchObject({ lostBlanks: 2, newBlanks: 0 })
    const gained = mergePlan('a\n\n\nb', ['a\n\nb'])
    expect(gained?.sources[0]).toMatchObject({ lostBlanks: 0, newBlanks: 1 })
  })

  it('shows a line that no run covers, which the check allows within its count', () => {
    const plan = mergePlan('p\nq\nr\nq', ['p\nq', 'q\nr'])
    expect(plan?.repeated).toEqual(['q'])
  })

  it('takes an empty note with nothing to place', () => {
    const plan = mergePlan('a', ['a', '  \n'])
    expect(plan?.sources[1]).toEqual({ lines: 0, at: null, moved: false, folded: [], lostBlanks: 0, newBlanks: 0 })
  })

  it('counts by real line numbers, with CRLF too', () => {
    expect(mergePlan('a\r\n\r\nb\r\nc', ['a\n\nb', 'c'])?.sources[1].at).toEqual({ from: 4, to: 4 })
  })
})

describe('holdsEveryLine', () => {
  it('lets two runs overlap by a line', () => {
    expect(holdsEveryLine('a\nb\nc', ['a\nb', 'b\nc'])).toBe(true)
  })
})
