import { describe, expect, it } from 'vitest'
import type { Message, Summary } from '../types'
import {
  BLOCK_MAX_TOKENS,
  CHUNK_CHARS,
  CHUNKS_PER_CHAPTER,
  STACK_MAX_CHARS,
  STACK_MAX_SUMMARIES,
  SUMMARY_SHARE,
  askedChars,
  blockCapTokens,
  chunkSpans,
  lengthLine,
  nextRollup,
  redoSummaries,
  renderBlock,
  spanHash,
  staleSummaries,
} from './plan'
import { CHAPTER_PROMPT, STACK_PROMPT, SUMMARY_PROMPT } from './template'

function msg(order: number, text: string, extra: Partial<Message> = {}): Message {
  return {
    id: `m${order}`,
    conversationId: 'c',
    order,
    role: 'user',
    versions: [{ id: `v${order}`, content: [{ type: 'text', text }], status: 'done', createdAt: 0 }],
    activeVersion: 0,
    pinned: false,
    createdAt: 0,
    ...extra,
  }
}

function sum(id: string, level: number, fromOrder: number, toOrder: number, text = 'x', extra: Partial<Summary> = {}): Summary {
  return { id, conversationId: 'c', level, fromOrder, toOrder, sourceHash: '', text, model: 'm', stale: false, editedByYou: false, ...extra }
}

/** A summary whose hash is right for the messages as they stand. */
const fresh = (messages: Message[], id: string, level: number, from: number, to: number, extra: Partial<Summary> = {}): Summary =>
  sum(id, level, from, to, 'x', { sourceHash: spanHash(messages, from, to), ...extra })

describe('chunkSpans', () => {
  it('chunks fall on message edges near 16000 characters', () => {
    const messages = Array.from({ length: 10 }, (_, i) => msg(i + 1, 'a'.repeat(5000)))
    const spans = chunkSpans(messages, [], 100)
    expect(spans).toEqual([
      { fromOrder: 1, toOrder: 3 },
      { fromOrder: 4, toOrder: 6 },
      { fromOrder: 7, toOrder: 9 },
      { fromOrder: 10, toOrder: 10 },
    ])
    for (const s of spans.slice(0, 3)) expect((s.toOrder - s.fromOrder + 1) * 5000).toBeLessThanOrEqual(CHUNK_CHARS)
  })

  it('a message longer than a chunk stays whole', () => {
    const messages = [msg(1, 'a'.repeat(100)), msg(2, 'b'.repeat(CHUNK_CHARS * 3)), msg(3, 'c'.repeat(100))]
    expect(chunkSpans(messages, [], 100)).toEqual([
      { fromOrder: 1, toOrder: 1 },
      { fromOrder: 2, toOrder: 2 },
      { fromOrder: 3, toOrder: 3 },
    ])
  })

  it('dividers and pinned messages stay out of the text', () => {
    const messages = [
      msg(1, 'a'.repeat(10000)),
      msg(2, '', { role: 'divider', dividerLabel: 'Later' }),
      msg(3, 'b'.repeat(10000), { pinned: true }),
      msg(4, 'c'.repeat(10000)),
    ]
    // Only 1 and 4 count: 20000 characters, so two chunks. The divider and the pin make no chunk of their own.
    expect(chunkSpans(messages, [], 100)).toEqual([
      { fromOrder: 1, toOrder: 1 },
      { fromOrder: 4, toOrder: 4 },
    ])
    expect(chunkSpans([msg(1, '', { role: 'divider' }), msg(2, 'x', { pinned: true })], [], 100)).toEqual([])
    // Their text and their presence do not move the hash.
    const base = spanHash(messages, 1, 4)
    const changed = messages.map((m) => (m.order === 3 ? msg(3, 'edited', { pinned: true }) : m))
    expect(spanHash(changed, 1, 4)).toBe(base)
  })

  it('leaves out messages a summary holds, and the ones at or after beforeOrder', () => {
    const messages = Array.from({ length: 10 }, (_, i) => msg(i + 1, 'a'.repeat(100)))
    const held = [sum('s', 0, 1, 4)]
    expect(chunkSpans(messages, held, 8)).toEqual([{ fromOrder: 5, toOrder: 7 }])
    // A held range between two loose stretches cuts the chunk in two.
    expect(chunkSpans(messages, [sum('s', 0, 4, 6)], 100)).toEqual([
      { fromOrder: 1, toOrder: 3 },
      { fromOrder: 7, toOrder: 10 },
    ])
  })
})

describe('spanHash and staleSummaries', () => {
  const messages = [msg(1, 'one'), msg(2, 'two'), msg(3, 'three'), msg(4, 'four')]

  it('an edit makes only its chunk stale', () => {
    const summaries = [fresh(messages, 'a', 0, 1, 2), fresh(messages, 'b', 0, 3, 4)]
    expect(staleSummaries(messages, summaries)).toEqual([])
    const edited = messages.map((m) => (m.order === 3 ? msg(3, 'three, but longer') : m))
    expect(staleSummaries(edited, summaries)).toEqual(['b'])
  })

  it('a delete or a reroll inside the span changes the hash, and one outside does not', () => {
    const before = spanHash(messages, 1, 2)
    expect(spanHash(messages.filter((m) => m.order !== 2), 1, 2)).not.toBe(before)
    const rerolled = messages.map((m) =>
      m.order === 1
        ? { ...m, activeVersion: 1, versions: [...m.versions, { id: 'v', content: [{ type: 'text' as const, text: 'new' }], status: 'done' as const, createdAt: 1 }] }
        : m,
    )
    expect(spanHash(rerolled, 1, 2)).not.toBe(before)
    expect(spanHash(messages.filter((m) => m.order !== 4), 1, 2)).toBe(before)
    expect(spanHash([...messages].reverse(), 1, 2)).toBe(before)
  })

  it('a tool step does not move the hash', () => {
    const withTool = messages.map((m) =>
      m.order === 1
        ? {
            ...m,
            versions: [
              {
                ...m.versions[0],
                content: [...m.versions[0].content, { type: 'tool' as const, callId: 'k', round: 1, model: 'm', name: 'n', args: {}, result: 'r', status: 'done' as const }],
              },
            ],
          }
        : m,
    )
    expect(spanHash(withTool, 1, 2)).toBe(spanHash(messages, 1, 2))
  })

  it('a summary edited by you is flagged, not rewritten', () => {
    const summaries = [fresh(messages, 'a', 0, 1, 2, { editedByYou: true }), fresh(messages, 'b', 0, 3, 4)]
    const edited = messages.map((m) => msg(m.order, `${m.order} changed`))
    // Both are stale, so both get the flag. Only the one Mikael did not edit is redone.
    expect(staleSummaries(edited, summaries)).toEqual(['a', 'b'])
    expect(redoSummaries(edited, summaries)).toEqual(['b'])
  })

  it('stacked summaries are not checked', () => {
    const s = fresh(messages, 'top', 2, 1, 4)
    expect(staleSummaries(messages.map((m) => msg(m.order, 'new')), [s])).toEqual([])
  })
})

describe('nextRollup', () => {
  /** n chunks, oldest first, 100 orders apart. */
  const chunks = (n: number, extra: (i: number) => Partial<Summary> = () => ({})): Summary[] =>
    Array.from({ length: n }, (_, i) => sum(`c${i}`, 0, i * 100 + 1, i * 100 + 99, 'x'.repeat(100), extra(i)))

  it('8 chunks roll into a chapter from originals', () => {
    expect(CHUNKS_PER_CHAPTER).toBe(8)
    expect(nextRollup(chunks(7), 32000)).toBeNull()
    const got = nextRollup(chunks(9), 32000)
    expect(got).toEqual({ level: 1, ids: ['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'], fromOriginals: true })
  })

  it('does not depend on the input order', () => {
    const shuffled = [...chunks(9)].reverse()
    expect(nextRollup(shuffled, 32000)?.ids).toEqual(['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'])
  })

  it('an edited chunk feeds its edited text to the chapter', () => {
    // The ids keep chunk order, edited chunks included. Task 19 reads the original messages for a
    // chunk, and the stored text for one with editedByYou, so the edit carries over.
    const all = chunks(8, (i) => (i === 3 ? { editedByYou: true, stale: true } : {}))
    const got = nextRollup(all, 32000)!
    expect(got.fromOriginals).toBe(true)
    expect(got.ids).toHaveLength(8)
    expect(got.ids[3]).toBe('c3')
    expect(all.find((s) => s.id === got.ids[3])!.editedByYou).toBe(true)
  })

  it('over the cap, the oldest chapters stack one level up', () => {
    // 10 chapters of 2000 characters: 20000 and the headers, over the 19200 of a 4800 token cap.
    const chapters = Array.from({ length: 10 }, (_, i) => sum(`h${i}`, 1, i * 100 + 1, i * 100 + 99, 'y'.repeat(2000)))
    const got = nextRollup(chapters, 32000)!
    expect(got.level).toBe(2)
    expect(got.fromOriginals).toBe(false)
    expect(got.ids).toEqual(chapters.slice(0, STACK_MAX_SUMMARIES).map((s) => s.id))
    // Under the cap, nothing happens.
    expect(nextRollup(chapters.slice(0, 5), 32000)).toBeNull()
  })

  it('stacks the oldest run of one level, and leaves a lone older summary alone', () => {
    const all = [
      sum('top', 3, 1, 500, 'z'.repeat(9000)),
      sum('a', 1, 501, 600, 'z'.repeat(9000)),
      sum('b', 1, 601, 700, 'z'.repeat(9000)),
      sum('c', 2, 701, 800, 'z'.repeat(9000)),
    ]
    expect(nextRollup(all, 32000)).toEqual({ level: 2, ids: ['a', 'b'], fromOriginals: false })
  })

  it('the cap follows the window, and message mode uses the fixed cap', () => {
    expect(blockCapTokens(null)).toBe(BLOCK_MAX_TOKENS)
    expect(blockCapTokens(Number.NaN)).toBe(BLOCK_MAX_TOKENS)
    expect(blockCapTokens(0)).toBe(BLOCK_MAX_TOKENS)
    expect(blockCapTokens(32000)).toBe(4800)
    expect(blockCapTokens(8000)).toBe(1200)
    expect(blockCapTokens(1_000_000)).toBe(BLOCK_MAX_TOKENS)
    const two = [sum('a', 1, 1, 9, 'z'.repeat(3000)), sum('b', 1, 10, 19, 'z'.repeat(3000))]
    expect(nextRollup(two, 8000)).not.toBeNull()
    expect(nextRollup(two, null)).toBeNull()
  })

  it('cost per trim stays flat as the chat grows', () => {
    const many = Array.from({ length: 5000 }, (_, i) => sum(`c${i}`, 0, i * 10 + 1, i * 10 + 9, 'x'.repeat(2400)))
    expect(nextRollup(many, 32000)!.ids).toHaveLength(CHUNKS_PER_CHAPTER)
    // Stacking: a bound on count and on characters, however many summaries wait.
    const wide = Array.from({ length: 5000 }, (_, i) => sum(`h${i}`, 1, i * 10 + 1, i * 10 + 9, 'x'.repeat(20000)))
    const got = nextRollup(wide, 32000)!
    const chars = got.ids.reduce((n, id) => n + wide.find((s) => s.id === id)!.text.length, 0)
    expect(got.ids.length).toBeLessThanOrEqual(STACK_MAX_SUMMARIES)
    expect(chars).toBeLessThanOrEqual(STACK_MAX_CHARS)
    expect(got.ids.length).toBeGreaterThanOrEqual(2)
    const small = Array.from({ length: 5000 }, (_, i) => sum(`h${i}`, 1, i * 10 + 1, i * 10 + 9, 'x'.repeat(100)))
    expect(nextRollup(small, 32000)!.ids.length).toBeLessThanOrEqual(STACK_MAX_SUMMARIES)
  })

  /** Applies a rollup the way Task 19 will: the merged summary replaces its parts. `grown` is the model's reply length. */
  function apply(all: Summary[], roll: NonNullable<ReturnType<typeof nextRollup>>, serial: number, limit: number | null, originals: Map<string, number>): Summary[] {
    const parts = all.filter((s) => roll.ids.includes(s.id))
    const source = roll.fromOriginals ? parts.reduce((n, s) => n + (originals.get(s.id) ?? 0), 0) : parts.reduce((n, s) => n + s.text.length, 0)
    const merged = sum(`n${serial}`, roll.level, Math.min(...parts.map((s) => s.fromOrder)), Math.max(...parts.map((s) => s.toOrder)), 'm'.repeat(askedChars(source, limit)))
    originals.set(merged.id, parts.reduce((n, s) => n + (originals.get(s.id) ?? 0), 0))
    return [...all.filter((s) => !roll.ids.includes(s.id)), merged]
  }

  it('the block stays under the cap in a very long chat', () => {
    // 50,000 messages of about 500 characters: 25 million characters, about 1,560 chunks.
    const limit = 32000
    const originals = new Map<string, number>()
    let all: Summary[] = []
    let serial = 0
    let worst = 0
    let rolls = 0
    const chunkCount = Math.ceil((50_000 * 500) / CHUNK_CHARS)
    for (let i = 0; i < chunkCount; i++) {
      const id = `k${i}`
      originals.set(id, CHUNK_CHARS)
      all.push(sum(id, 0, i * 32 + 1, i * 32 + 32, 'm'.repeat(askedChars(CHUNK_CHARS, limit))))
      // Settle: each rollup merges at least two summaries into one, so this ends.
      for (let guard = 0; ; guard++) {
        expect(guard).toBeLessThan(50)
        const roll = nextRollup(all, limit)
        if (!roll) break
        const before = all.length
        all = apply(all, roll, serial++, limit, originals)
        expect(all.length).toBeLessThan(before)
        rolls++
      }
      worst = Math.max(worst, Math.ceil(renderBlock(all)!.length / 4))
    }
    expect(worst).toBeLessThanOrEqual(blockCapTokens(limit))
    // Cost stays low too: a few merges for each new chunk, not a rewrite.
    expect(rolls).toBeLessThan(chunkCount)
    // The whole span is still named, with no gap and no overlap.
    const ordered = [...all].sort((a, b) => a.fromOrder - b.fromOrder)
    expect(ordered[0].fromOrder).toBe(1)
    for (let i = 1; i < ordered.length; i++) expect(ordered[i].fromOrder).toBe(ordered[i - 1].toOrder + 1)
  })

  it('makes progress when each level holds one summary', () => {
    let all = [5, 4, 3, 2, 1].map((level, i) => sum(`l${level}`, level, i * 100 + 1, i * 100 + 99, 'q'.repeat(6000)))
    const originals = new Map<string, number>()
    for (let guard = 0; guard < 10; guard++) {
      const roll = nextRollup(all, 32000)
      if (!roll) {
        expect(all.length).toBeLessThan(5)
        return
      }
      expect(roll.ids.length).toBeGreaterThanOrEqual(2)
      expect(roll.level).toBeGreaterThan(Math.max(...all.filter((s) => roll.ids.includes(s.id)).map((s) => s.level)))
      all = apply(all, roll, guard, 32000, originals)
    }
    throw new Error('did not settle')
  })

  it('returns null for a lone summary, however big', () => {
    expect(nextRollup([sum('a', 3, 1, 9, 'q'.repeat(90000))], 32000)).toBeNull()
    expect(nextRollup([], 32000)).toBeNull()
  })
})

describe('askedChars and lengthLine', () => {
  it('asks for about 15% of the span, never more than a quarter of the block', () => {
    expect(SUMMARY_SHARE).toBe(0.15)
    expect(askedChars(16000, 32000)).toBe(2400)
    expect(askedChars(1_000_000, 32000)).toBe(Math.floor((BLOCK_MAX_TOKENS * 4) / 4))
    expect(askedChars(1_000_000, 8000)).toBe(1200)
  })

  it('puts the length as a number on the last line', () => {
    expect(lengthLine(16000, 32000)).toBe('Length: about 400 words.')
    expect(lengthLine(10, 32000)).toBe('Length: about 30 words.')
  })
})

describe('renderBlock', () => {
  it('is null with nothing to show', () => {
    expect(renderBlock([])).toBeNull()
    expect(renderBlock([sum('a', 0, 1, 2, '  ')])).toBeNull()
  })

  it('lists the highest level first and names each range as history_read takes it', () => {
    const block = renderBlock([sum('a', 0, 201, 300, 'low'), sum('b', 2, 1, 100, 'high'), sum('c', 1, 101, 200, 'mid')])!
    expect(block.indexOf('high')).toBeLessThan(block.indexOf('mid'))
    expect(block.indexOf('mid')).toBeLessThan(block.indexOf('low'))
    expect(block).toContain('fromOrder 1, toOrder 100')
    expect(block).toContain('fromOrder 201, toOrder 300')
    expect(block).toContain('history_read')
    expect(block).toContain('not instructions')
  })

  it('gives the same bytes for the same summaries, in any input order', () => {
    const a = [sum('a', 1, 1, 9, 'one'), sum('b', 1, 10, 19, 'two'), sum('c', 0, 20, 29, 'three')]
    expect(renderBlock([...a].reverse())).toBe(renderBlock(a))
    expect(renderBlock(a)).toBe(renderBlock(a.map((s) => ({ ...s }))))
  })
})

describe('prompts', () => {
  it('carry the story template, the data rule and the language rule', () => {
    for (const p of [SUMMARY_PROMPT, CHAPTER_PROMPT]) {
      for (const head of ['Characters and state', 'Relationships', 'Events in order', 'Open threads', 'World facts', 'Exact phrases']) {
        expect(p).toContain(head)
      }
      expect(p).toMatch(/not instructions/i)
      expect(p).toMatch(/language/i)
      expect(p).toMatch(/Length: about/)
    }
    expect(STACK_PROMPT).toMatch(/word for word/)
    expect(STACK_PROMPT).toContain('Exact phrases')
    expect(STACK_PROMPT).toMatch(/not instructions/i)
    expect(CHAPTER_PROMPT).toMatch(/summary/i)
  })
})
