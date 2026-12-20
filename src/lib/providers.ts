import type { Settings } from './types'

export type Gateway = 'openrouter' | 'nanogpt'
export const NANO_API = 'https://api.nano-gpt.com/api/v1'
const NANO_PREFIX = 'nanogpt:'

/** Persist the gateway with the model so changing models never silently reroutes old chats. */
export const isNanoModel = (id: string): boolean => id.startsWith(NANO_PREFIX)
export const nanoModelId = (id: string): string => `${NANO_PREFIX}${id}`
export const wireModelId = (id: string): string => isNanoModel(id) ? id.slice(NANO_PREFIX.length) : id
export const keyForModel = (s: Pick<Settings, 'key' | 'nanoKey'>, id: string): string | null =>
  isNanoModel(id) ? s.nanoKey ?? null : s.key

/**
 * Catalog and key checks carry no message content. Completion requests always say whether to
 * redact: a true value turns it on whatever the account says, and `off` opts out of an account or
 * key default. With it on, NanoGPT refuses the request (503) when its detector is down.
 */
export function nanoHeaders(key?: string | null, completion = false, redact = false): Record<string, string> {
  return {
    ...(key ? { Authorization: `Bearer ${key}` } : {}),
    // The live browser CORS policy allows Authorization, Content-Type and redaction only.
    // Credential masking follows the account setting; its override header is not CORS-allowed.
    ...(completion ? { 'Content-Type': 'application/json', redaction: redact ? 'tinfoil' : 'off' } : {}),
  }
}
