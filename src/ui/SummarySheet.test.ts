import { describe, expect, it } from 'vitest'
import type { Summary } from '../lib/types'
import { overCap, summaryCount, summaryLine, summaryRange } from './SummarySheet'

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
