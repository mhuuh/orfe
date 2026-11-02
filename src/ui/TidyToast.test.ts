import { describe, expect, it } from 'vitest'
import { undoLine } from './TidyToast'

describe('undoLine', () => {
  it('counts what went back', () => {
    expect(undoLine({ undone: ['a', 'b'], kept: [] }, [])).toBe('Put back 2 notes.')
    expect(undoLine({ undone: ['a'], kept: [] }, [])).toBe('Put back 1 note.')
  })

  it('names one note that stayed', () => {
    expect(undoLine({ undone: ['a', 'b'], kept: ['c'] }, ['Harbour'])).toBe('Put back 2 notes. Harbour stays as it is: it changed later.')
  })

  it('names two notes that stayed, and counts more', () => {
    expect(undoLine({ undone: [], kept: ['a', 'b'] }, ['Harbour', 'Port'])).toBe('Nothing went back. Harbour and Port stay as they are: they changed later.')
    expect(undoLine({ undone: ['d'], kept: ['a', 'b', 'c'] }, ['A', 'B', 'C'])).toBe('Put back 1 note. 3 notes stay as they are: they changed later.')
  })

  it('says so when nothing was left to do', () => {
    expect(undoLine({ undone: [], kept: [] }, [])).toBe('Nothing to undo.')
  })
})
