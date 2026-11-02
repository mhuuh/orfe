import { describe, expect, it } from 'vitest'
import type { Summary } from '../lib/types'
import { overCap, ownWordsOverCap, shownRows, summaryCount, summaryLine, summaryRange } from './SummarySheet'

const row = (over: Partial<Summary> = {}): Summary => ({
  id: 's',
  conversationId: 'c',
  level: 0,
  fromOrder: 1,
  toOrder: 40,
  sourceHash: '',
  text: '',
  model: 'm',
  stale: false,
  editedByYou: false,
  ...over,
})

describe('summary words', () => {
  it('counts and spans the rows', () => {
    expect(summaryCount(1)).toBe('1 summary')
    expect(summaryCount(3)).toBe('3 summaries')
    expect(summaryRange([row({ toOrder: 80, fromOrder: 41 }), row()])).toBe('Messages 1 to 80')
  })

  it('names the level and the flags of one row', () => {
    expect(summaryLine(row())).toBe('Messages 1 to 40 · chunk')
    expect(summaryLine(row({ level: 1 }))).toBe('Messages 1 to 40 · chapter')
    expect(summaryLine(row({ level: 3, editedByYou: true, stale: true }))).toBe('Messages 1 to 40 · condensed · your edit · messages changed')
  })

  it('a rollup says it holds his words, and does not call the model text his', () => {
    expect(summaryLine(row({ level: 1, editedByYou: true, carried: 'mine' }))).toBe('Messages 1 to 40 · chapter · holds your words')
  })
})

describe('shownRows', () => {
  const a = row({ id: 'a', fromOrder: 1, toOrder: 10 })
  const b = row({ id: 'b', fromOrder: 11, toOrder: 20 })

  it('keeps a row he is editing, in its place, after a merge takes it', () => {
    const merged = row({ id: 'm', level: 1, fromOrder: 1, toOrder: 10 })
    const { list, gone } = shownRows([b, merged], { row: a, text: 'His words.' })
    expect(gone).toBe(true)
    expect(list.map((r) => r.id)).toEqual(['m', 'a', 'b'])
  })

  it('adds nothing while the row is there, or with no draft', () => {
    expect(shownRows([b, a], { row: a, text: 'His words.' })).toEqual({ list: [a, b], gone: false })
    expect(shownRows([b, a], null)).toEqual({ list: [a, b], gone: false })
  })
})

describe('overCap', () => {
  it('warns past the cap of a token window', () => {
    const setting = { mode: 'tokens', limit: 10000, trimTo: 0.7 } as const
    expect(overCap('x'.repeat(6000), setting)).toBe(false)
    expect(overCap('x'.repeat(6001), setting)).toBe(true)
  })

  it('uses the plain cap in message mode, not a count of messages', () => {
    const setting = { mode: 'messages', limit: 40, trimTo: 0.7 } as const
    expect(overCap('x'.repeat(19200), setting)).toBe(false)
    expect(overCap('x'.repeat(19201), setting)).toBe(true)
  })
})

describe('ownWordsOverCap', () => {
  const setting = { mode: 'tokens', limit: 10000, trimTo: 0.7 } as const

  it('adds up his words across the rows, and only his', () => {
    const model = row({ text: 'x'.repeat(9000) })
    const his = row({ text: 'y'.repeat(3100), editedByYou: true })
    const carried = row({ text: 'z'.repeat(9000), editedByYou: true, carried: 'w'.repeat(3000) })
    expect(ownWordsOverCap([model, his], setting)).toBe(false)
    expect(ownWordsOverCap([his, carried], setting)).toBe(true)
  })
})
