import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkNanoKey, fetchNanoModels, nanoToRaw } from './nanogpt'
import { toModelInfo } from './catalog'
import { keyForModel } from './providers'

afterEach(() => vi.unstubAllGlobals())

describe('NanoGPT integration', () => {
  it('keeps same-named models and their credentials separate', () => {
    const keys = { key: 'router-only', nanoKey: 'nano-only' }
    expect(keyForModel(keys, 'vendor/model')).toBe('router-only')
    expect(keyForModel(keys, 'nanogpt:vendor/model')).toBe('nano-only')
    expect(keyForModel({ ...keys, nanoKey: null }, 'nanogpt:vendor/model')).toBeNull()
  })

  it('normalizes actual NanoGPT price units and capabilities without inventing free prices', () => {
    const m = toModelInfo(nanoToRaw({ id: 'vendor/model', pricing: { prompt: 0.3, completion: 2 }, capabilities: { vision: true, tool_calling: true } }))
    expect(m.id).toBe('nanogpt:vendor/model')
    expect(m.priceIn).toBeCloseTo(0.3)
    expect(m.priceOut).toBeCloseTo(2)
    expect(m.tools).toBe(true)
    expect(m.inputModalities).toEqual(['text', 'image'])
    expect(toModelInfo(nanoToRaw({ id: 'unknown-price' })).free).toBe(false)
  })

  it('excludes unavailable models and authenticates catalog requests only to NanoGPT', async () => {
    const fetch = vi.fn(async () => Response.json({ data: [{ id: 'ready' }, { id: 'paused', available: false }] }))
    vi.stubGlobal('fetch', fetch)
    expect((await fetchNanoModels('nano-test')).map((m) => m.id)).toEqual(['nanogpt:ready'])
    expect(fetch).toHaveBeenCalledWith('https://api.nano-gpt.com/api/v1/models?detailed=true', expect.objectContaining({ headers: { Authorization: 'Bearer nano-test' }, redirect: 'error', referrerPolicy: 'no-referrer' }))
  })

  it('validates keys at the authenticated key endpoint, rather than a public model list', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('{}', { status: 401 }))
    vi.stubGlobal('fetch', fetch)
    await expect(checkNanoKey('bad')).rejects.toThrow('HTTP 401')
    expect(fetch.mock.calls[0]?.[0]).toBe('https://api.nano-gpt.com/api/v1/api-keys/current')
  })
})
