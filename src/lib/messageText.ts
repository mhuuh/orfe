import type { Message } from './types'

/**
 * The text of the active version, as stored. Strip and plain change what goes out, not what is
 * stored, so they have no effect here. Tool steps stay out: history search covers messages, and
 * notes have their own search. A leaf file, so pure logic can use it without the storage seam.
 */
export const textOf = (m: Message): string =>
  (m.versions[m.activeVersion]?.content ?? []).flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n')
