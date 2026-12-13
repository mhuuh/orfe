import type { RawModel } from './openrouter'
import { NANO_API, nanoHeaders, nanoModelId } from './providers'

export interface NanoModel {
  id: string
  name?: string
  created?: number
  available?: boolean
  context_length?: number
  pricing?: { prompt?: number; completion?: number; unit?: string }
  capabilities?: { vision?: boolean; tool_calling?: boolean; reasoning?: boolean }
}

/** NanoGPT prices are per million tokens, unlike OpenRouter's per-token strings. */
export function nanoToRaw(m: NanoModel): RawModel {
  const price = (n: number | undefined) => n === undefined || !Number.isFinite(n) || n < 0 ? '-1' : String(n / 1_000_000)
  return {
    id: nanoModelId(m.id),
    name: `${m.name ?? m.id} · NanoGPT`,
    created: m.created ?? 0,
    context_length: m.context_length ?? 0,
    pricing: { prompt: price(m.pricing?.prompt), completion: price(m.pricing?.completion) },
    architecture: { input_modalities: m.capabilities?.vision ? ['text', 'image'] : ['text'], output_modalities: ['text'] },
    supported_parameters: m.capabilities?.tool_calling ? ['tools'] : [],
  }
}

export async function fetchNanoModels(key: string): Promise<RawModel[]> {
  const res = await fetch(`${NANO_API}/models?detailed=true`, {
    headers: nanoHeaders(key), credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
  })
  if (!res.ok) throw new Error(`NanoGPT model list failed: HTTP ${res.status}`)
  const j = await res.json() as { data?: NanoModel[] }
  return (j.data ?? []).filter((m) => m.available !== false).map(nanoToRaw)
}

export async function checkNanoKey(key: string): Promise<void> {
  const res = await fetch(`${NANO_API}/api-keys/current`, {
    headers: nanoHeaders(key), credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
  })
  if (!res.ok) throw new Error(`NanoGPT key check failed: HTTP ${res.status}`)
  // The key-info body can contain credential labels. Do not retain or display it.
}
