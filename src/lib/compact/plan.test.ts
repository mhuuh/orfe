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
  carriedText,
  mergedFlags,
  nextRollup,
  passParts,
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

describe('the block head', () => {
  it('does not say that every message has left: a row can reach over the window start', () => {
    expect(renderBlock([sum('a', 0, 1, 2, 'Text.')])).toContain('Most of those messages are no longer in your window.')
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

  it('a stacked summary gets the flag but is never redone', () => {
    const s = fresh(messages, 'top', 2, 1, 4)
    const edited = messages.map((m) => msg(m.order, 'new'))
    expect(staleSummaries(edited, [s])).toEqual(['top'])
    expect(redoSummaries(edited, [s])).toEqual([])
  })

  it("a merge keeps Mikael's edit and the flag, so a later edit flags the chapter and does not redo it", () => {
    const parts = [fresh(messages, 'a', 0, 1, 2, { editedByYou: true, stale: true }), fresh(messages, 'b', 0, 3, 4)]
    expect(mergedFlags(parts)).toEqual({ editedByYou: true, stale: true })
    expect(mergedFlags([parts[1]])).toEqual({ editedByYou: false, stale: false })
    const chapter = { ...fresh(messages, 'ch', 1, 1, 4), ...mergedFlags(parts) }
    const edited = messages.map((m) => (m.order === 2 ? msg(2, 'two, changed again') : m))
    expect(staleSummaries(edited, [chapter])).toEqual(['ch'])
    expect(redoSummaries(edited, [chapter])).toEqual([])
  })
})

describe('passParts', () => {
  const messages = [msg(1, 'one'), msg(2, 'two', { role: 'assistant' }), msg(3, 'three'), msg(4, 'four', { pinned: true })]

  it('a chunk goes in as its messages, and an edited one as his text', () => {
    const plain = sum('a', 0, 1, 2, 'machine text')
    const his = sum('b', 0, 3, 4, 'Mikael wrote this', { editedByYou: true })
    const got = passParts(messages, [his, plain], true)
    expect(got.parts).toHaveLength(2)
    // In chat order, whatever the order given.
    expect(got.parts[0]).toContain('fromOrder 1, toOrder 2')
    expect(got.parts[0]).toContain('user: one')
    expect(got.parts[0]).toContain('assistant: two')
    expect(got.parts[0]).not.toContain('machine text')
    expect(got.parts[1]).toContain('Mikael wrote this')
    expect(got.parts[1]).toMatch(/written by the user/)
    expect(got.parts[1]).not.toContain('three')
    expect(got.chars).toBe('one'.length + 'two'.length + 'Mikael wrote this'.length)
  })

  it('a stack goes in as summary text, his marked as his', () => {
    const got = passParts(messages, [sum('a', 1, 1, 2, 'one'), sum('b', 1, 3, 4, 'two', { editedByYou: true })], false)
    expect(got.parts[0]).not.toMatch(/written by the user/)
    expect(got.parts[1]).toMatch(/written by the user/)
    expect(got.chars).toBe(6)
  })

  it('a rollup that holds his words is not marked as all his', () => {
    const got = passParts(messages, [sum('a', 1, 1, 2, 'model text', { editedByYou: true, carried: 'his' })], false)
    expect(got.parts[0]).toContain('(holds text written by the user)')
    expect(got.parts[0]).not.toContain('(summary written by the user)')
  })
})

describe('carriedText', () => {
  it('takes his edits, oldest first, and from a rollup only his part', () => {
    const rows = [
      sum('c', 1, 9, 10, 'a whole edit', { editedByYou: true }),
      sum('b', 1, 5, 6, 'model text', { editedByYou: true, carried: 'carried on' }),
      sum('a', 0, 1, 2, 'model only'),
    ]
    expect(carriedText(rows)).toBe('carried on\n\na whole edit')
    expect(carriedText([rows[2]])).toBeNull()
  })
})

describe('nextRollup', () => {
  /** n chunks, oldest first, 100 orders apart. */
  const chunks = (n: number, chars = 100, extra: (i: number) => Partial<Summary> = () => ({})): Summary[] =>
    Array.from({ length: n }, (_, i) => sum(`c${i}`, 0, i * 100 + 1, i * 100 + 99, 'x'.repeat(chars), extra(i)))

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
    // The ids keep chunk order, edited chunks included. `passParts` reads the original messages of a
    // chunk, and the stored text of one with editedByYou, so his edit carries over.
    const messages = Array.from({ length: 8 }, (_, i) => msg(i * 100 + 1, `original ${i}`))
    const all = chunks(8, 100, (i) => (i === 3 ? { editedByYou: true, stale: true, text: 'HIS TEXT' } : {}))
    const got = nextRollup(all, 32000)!
    expect(got.fromOriginals).toBe(true)
    expect(got.ids).toHaveLength(8)
    const pass = passParts(messages, all.filter((s) => got.ids.includes(s.id)), got.fromOriginals)
    expect(pass.parts[3]).toContain('HIS TEXT')
    expect(pass.parts[3]).not.toContain('original 3')
    expect(pass.parts[2]).toContain('original 2')
    // The chapter keeps his edit and the flag.
    expect(mergedFlags(all.filter((s) => got.ids.includes(s.id)))).toEqual({ editedByYou: true, stale: true })
  })

  it('over the cap, a run of chunks becomes a chapter from originals, never a stack', () => {
    // 5 chunks of 4000 characters: 20000 and the head, over the 19200 of a 4800 token cap.
    const got = nextRollup(chunks(5, 4000), 32000)
    expect(got).toEqual({ level: 1, ids: ['c0', 'c1', 'c2', 'c3', 'c4'], fromOriginals: true })
    // A lone chunk is not a chapter.
    expect(nextRollup(chunks(1, 60000), 32000)).toBeNull()
  })

  it('over the cap, the oldest chapters stack one level up', () => {
    const chapters = Array.from({ length: 10 }, (_, i) => sum(`h${i}`, 1, i * 100 + 1, i * 100 + 99, 'y'.repeat(2000)))
    const got = nextRollup(chapters, 32000)!
    expect(got.level).toBe(2)
    expect(got.fromOriginals).toBe(false)
    expect(got.ids).toEqual(chapters.slice(0, STACK_MAX_SUMMARIES).map((s) => s.id))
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

  it('a stale stacked summary has no redo to wait for, so a full block can still merge it', () => {
    const big = (i: number): Summary => sum(`s${i}`, 2, i * 10 + 1, (i + 1) * 10, 'x'.repeat(6000), { stale: true })
    expect(nextRollup([0, 1, 2, 3].map(big), 32000)?.level).toBe(3)
  })

  it('a run stops at a stale summary that Mikael did not edit, and goes through one he did', () => {
    const big = (i: number, extra: Partial<Summary> = {}, chars = 5000): Summary => sum(`h${i}`, 1, i * 100 + 1, i * 100 + 99, 'y'.repeat(chars), extra)
    const stale = [big(0), big(1, { stale: true }), big(2), big(3)]
    expect(nextRollup(stale, 32000)!.ids).toEqual(['h2', 'h3'])
    const his = [big(0), big(1, { stale: true, editedByYou: true }), big(2), big(3)]
    expect(nextRollup(his, 32000)!.ids).toEqual(['h0', 'h1', 'h2', 'h3'])
    // Nothing to merge but a stale one.
    expect(nextRollup([big(0, {}, 8000), big(1, { stale: true }, 8000), big(2, {}, 8000)], 32000)).toBeNull()
  })

  it('a late chunk is not swallowed: a run never crosses an open span', () => {
    // Chunks of ten messages. The second is late (§11), so it is still open.
    const messages = Array.from({ length: 100 }, (_, i) => msg(i + 1, 'a'.repeat(1600)))
    const spans = chunkSpans(messages, [], 101)
    expect(spans).toHaveLength(10)
    const made = spans.map((s, i) => sum(`c${i}`, 0, s.fromOrder, s.toOrder, 'x'))
    const withoutLate = made.filter((s) => s.id !== 'c1')
    const open = chunkSpans(messages, withoutLate, 101)
    expect(open).toEqual([spans[1]])
    // The 8 after the hole are a run. The one before it is not part of it.
    expect(nextRollup(withoutLate, 32000, open)!.ids).toEqual(['c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9'])
    // Without the open span it would cross the hole.
    expect(nextRollup(withoutLate, 32000)!.ids).toContain('c0')
    // A hole in the middle of eight leaves two short runs: no chapter.
    const gap = made.slice(0, 9).filter((s) => s.id !== 'c4')
    expect(nextRollup(gap, 32000, chunkSpans(messages, gap, 91))).toBeNull()
  })

  it('"Summarise earlier messages" beside a chapter does not overlap it', () => {
    const before = chunks(3, 7000)
    const chapter = sum('ch', 1, 301, 600, 'y'.repeat(100))
    const after = Array.from({ length: 5 }, (_, i) => sum(`d${i}`, 0, 601 + i * 100, 699 + i * 100, 'x'.repeat(100)))
    const all = [...before, chapter, ...after]
    // Over the cap, only because of the first three. They make a chapter of their own.
    const got = nextRollup(all, 32000)!
    expect(got).toEqual({ level: 1, ids: ['c0', 'c1', 'c2'], fromOriginals: true })
    // Under the cap, 3 and 5 chunks are two short runs.
    expect(nextRollup([...chunks(3), chapter, ...after], 32000)).toBeNull()
  })

  it('with no pair at one level and no chunk, the two oldest merge across levels', () => {
    const all = [5, 4, 3].map((level, i) => sum(`l${level}`, level, i * 100 + 1, i * 100 + 99, 'q'.repeat(9000)))
    expect(nextRollup(all, 32000)).toEqual({ level: 6, ids: ['l5', 'l4'], fromOriginals: false })
  })

  it('the cap is 15% of a token window, and message mode uses the fixed cap', () => {
    expect(blockCapTokens(null)).toBe(BLOCK_MAX_TOKENS)
    expect(blockCapTokens(Number.NaN)).toBe(BLOCK_MAX_TOKENS)
    expect(blockCapTokens(0)).toBe(BLOCK_MAX_TOKENS)
    expect(blockCapTokens(32000)).toBe(4800)
    expect(blockCapTokens(8000)).toBe(1200)
    expect(blockCapTokens(1_000_000)).toBe(150_000)
    const two = [sum('a', 1, 1, 9, 'z'.repeat(3000)), sum('b', 1, 10, 19, 'z'.repeat(3000))]
    expect(nextRollup(two, 8000)).not.toBeNull()
    expect(nextRollup(two, null)).toBeNull()
  })

  it('a pass reads a bounded set however many summaries wait', () => {
    const many = Array.from({ length: 5000 }, (_, i) => sum(`c${i}`, 0, i * 10 + 1, i * 10 + 9, 'x'.repeat(2400)))
    expect(nextRollup(many, 32000)!.ids).toHaveLength(CHUNKS_PER_CHAPTER)
    const wide = Array.from({ length: 5000 }, (_, i) => sum(`h${i}`, 1, i * 10 + 1, i * 10 + 9, 'x'.repeat(20000)))
    const got = nextRollup(wide, 32000)!
    const chars = got.ids.reduce((n, id) => n + wide.find((s) => s.id === id)!.text.length, 0)
    expect(got.ids.length).toBeLessThanOrEqual(STACK_MAX_SUMMARIES)
    expect(chars).toBeLessThanOrEqual(STACK_MAX_CHARS)
    expect(got.ids.length).toBeGreaterThanOrEqual(2)
  })

  interface Run {
    chapters: number
    chunkStacks: number
    stacks: number
    rolls: number
    /** Characters a pass read, per chunk added. */
    readPerChunk: number
    worstSettled: number
    oldest: number
    all: Summary[]
  }

  /**
   * A long chat, chunk by chunk. Each rollup is applied the way Task 19 will: the merged summary
   * replaces its parts. The model answers at `factor` times the length asked.
   */
  function simulate(messages: number, limit: number | null, factor = 1): Run {
    const originals = new Map<string, number>()
    let all: Summary[] = []
    let serial = 0
    const run: Run = { chapters: 0, chunkStacks: 0, stacks: 0, rolls: 0, readPerChunk: 0, worstSettled: 0, oldest: 0, all }
    let read = 0
    const chunkCount = Math.ceil((messages * 500) / CHUNK_CHARS)
    for (let i = 0; i < chunkCount; i++) {
      const id = `k${i}`
      originals.set(id, CHUNK_CHARS)
      all.push(sum(id, 0, i * 32 + 1, i * 32 + 32, 'm'.repeat(Math.round(askedChars(CHUNK_CHARS, limit) * factor))))
      // Settle. Each rollup merges at least two summaries into one, so this ends.
      for (let guard = 0; ; guard++) {
        expect(guard).toBeLessThan(200)
        const roll = nextRollup(all, limit)
        if (!roll) break
        const parts = all.filter((s) => roll.ids.includes(s.id))
        expect(parts.length).toBeGreaterThanOrEqual(2)
        const origChars = parts.reduce((n, s) => n + (originals.get(s.id) ?? 0), 0)
        const textChars = parts.reduce((n, s) => n + s.text.length, 0)
        read += roll.fromOriginals ? origChars : textChars
        run.rolls++
        if (roll.fromOriginals) {
          run.chapters++
          expect(parts.every((p) => p.level === 0)).toBe(true)
        } else {
          run.stacks++
          if (parts.every((p) => p.level === 0)) run.chunkStacks++
        }
        const ask = roll.fromOriginals ? askedChars(origChars, limit) : askedChars(textChars, limit, true)
        const merged = sum(`n${serial++}`, roll.level, Math.min(...parts.map((s) => s.fromOrder)), Math.max(...parts.map((s) => s.toOrder)), 'm'.repeat(Math.round(ask * factor)))
        originals.set(merged.id, origChars)
        all = [...all.filter((s) => !roll.ids.includes(s.id)), merged]
      }
      run.worstSettled = Math.max(run.worstSettled, Math.ceil(renderBlock(all)!.length / 4))
    }
    run.readPerChunk = read / chunkCount
    run.all = all
    run.oldest = [...all].sort((a, b) => a.fromOrder - b.fromOrder)[0].text.length
    return run
  }

  it('the block stays under the cap in a very long chat', () => {
    const run = simulate(50_000, 32000)
    expect(run.worstSettled).toBeLessThanOrEqual(blockCapTokens(32000))
    // The whole span is still named, with no gap and no overlap.
    const ordered = [...run.all].sort((a, b) => a.fromOrder - b.fromOrder)
    expect(ordered[0].fromOrder).toBe(1)
    for (let i = 1; i < ordered.length; i++) expect(ordered[i].fromOrder).toBe(ordered[i - 1].toOrder + 1)
  })

  it('chapters come from originals, and the oldest story keeps a real slot', () => {
    for (const factor of [1, 1.25]) {
      const run = simulate(5000, 32000, factor)
      // Without a floor the old story shrank to 180 characters, and chunks were stacked from summaries.
      expect(run.chunkStacks).toBe(0)
      expect(run.chapters).toBeGreaterThan(40)
      expect(run.oldest).toBeGreaterThanOrEqual(1200)
    }
  })

  it('cost per trim stays flat as the chat grows', () => {
    // Characters a pass reads, per chunk added. Twice the chat must not read much more per chunk.
    const small = simulate(5000, 32000)
    const big = simulate(50_000, 32000)
    expect(big.readPerChunk).toBeLessThan(small.readPerChunk * 1.3)
    expect(big.readPerChunk).toBeLessThan(2.5 * CHUNK_CHARS)
  })

  it('makes progress when each level holds one summary', () => {
    let all = [5, 4, 3, 2, 1].map((level, i) => sum(`l${level}`, level, i * 100 + 1, i * 100 + 99, 'q'.repeat(6000)))
    for (let guard = 0; guard < 10; guard++) {
      const roll = nextRollup(all, 32000)
      if (!roll) {
        expect(all.length).toBeLessThan(5)
        return
      }
      expect(roll.ids.length).toBeGreaterThanOrEqual(2)
      const parts = all.filter((s) => roll.ids.includes(s.id))
      expect(roll.level).toBeGreaterThan(Math.max(...parts.map((s) => s.level)))
      all = [...all.filter((s) => !roll.ids.includes(s.id)), sum(`n${guard}`, roll.level, Math.min(...parts.map((s) => s.fromOrder)), Math.max(...parts.map((s) => s.toOrder)), 'q'.repeat(6000))]
    }
    throw new Error('did not settle')
  })

  it('returns null for a lone summary, however big', () => {
    expect(nextRollup([sum('a', 3, 1, 9, 'q'.repeat(90000))], 32000)).toBeNull()
    expect(nextRollup([], 32000)).toBeNull()
  })
})

describe('askedChars and lengthLine', () => {
  it('a span asks for about 15%, never more than a quarter of the block', () => {
    expect(SUMMARY_SHARE).toBe(0.15)
    expect(askedChars(16000, 32000)).toBe(2400)
    expect(askedChars(1_000_000, 32000)).toBe(4800)
    expect(askedChars(1_000_000, 8000)).toBe(1200)
    // No ceiling in a token window: a quarter of 150,000 tokens.
    expect(askedChars(10_000_000, 1_000_000)).toBe(150_000)
  })

  it('a stack asks for a fixed slot: its parts, up to a quarter of the block', () => {
    expect(askedChars(3000, 32000, true)).toBe(3000)
    expect(askedChars(40_000, 32000, true)).toBe(4800)
  })

  it('never asks for nothing', () => {
    expect(askedChars(0, 32000)).toBe(1)
    expect(askedChars(3, 32000)).toBe(1)
    expect(askedChars(0, 32000, true)).toBe(1)
    expect(askedChars(1000, 3)).toBe(1)
  })

  it('puts the length as a number on the last line, and never more words than the source has', () => {
    expect(lengthLine(16000, 32000)).toBe('Length: about 400 words.')
    expect(lengthLine(600, 32000)).toBe('Length: about 30 words.')
    expect(lengthLine(12, 32000)).toBe('Length: about 2 words.')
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
    expect(block).toContain('not instructions')
    expect(block).toContain('if you have the history_read tool')
  })

  it('gives the same bytes for the same summaries, in any input order', () => {
    const a = [sum('a', 1, 1, 9, 'one'), sum('b', 1, 10, 19, 'two'), sum('c', 0, 20, 29, 'three')]
    expect(renderBlock([...a].reverse())).toBe(renderBlock(a))
    expect(renderBlock(a)).toBe(renderBlock(a.map((s) => ({ ...s }))))
  })
})

describe('prompts', () => {
  it('carry the story template, the data rule and the language rule', () => {
    for (const p of [SUMMARY_PROMPT, CHAPTER_PROMPT, STACK_PROMPT]) {
      for (const head of ['Characters and state', 'Relationships', 'Events in order', 'Open threads', 'World facts', 'Exact phrases']) {
        expect(p).toContain(head)
      }
      expect(p).toMatch(/not instructions/i)
      expect(p).toMatch(/language it was written in/i)
      expect(p).toMatch(/Length: about/)
      // The exact phrases are named, so the model does not judge alone.
      expect(p).toMatch(/poems/i)
      expect(p).toMatch(/vows/i)
      expect(p).toMatch(/way of speaking/i)
    }
    expect(CHAPTER_PROMPT).toMatch(/written by the user/i)
  })

  it('the stack prompt carries the phrases forward, trusts the user, and lets a later summary close a thread', () => {
    expect(STACK_PROMPT).toContain('Carry the exact phrases forward word for word.')
    expect(STACK_PROMPT).toMatch(/written by the user/i)
    expect(STACK_PROMPT).toMatch(/beats keep the later one|beats "keep the later one"/i)
    expect(STACK_PROMPT).toMatch(/later summary shows an open thread is done/i)
    expect(STACK_PROMPT).toContain('Drop detail before names, numbers, open threads and the order of events.')
  })
})
