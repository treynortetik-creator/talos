// @vitest-environment node
// WP-V4: what a share becomes on the signed /share page, and the service worker's
// share-target handler. Shared title, text and URL travel in `share_content`; `text` is the typed note only.

import { describe, expect, it } from 'vitest'
import { normalizeMaterial, SHARE_TARGET_PATH } from '../../src/features/share/material.ts'
import { handleShareTarget, memoryPendingStore } from '../../src/features/share/shareTarget.ts'

describe('normalizeMaterial', () => {
  it('a non-web link is kept as text, not dropped and not sent as a url', () => {
    expect(normalizeMaterial({ url: 'javascript:alert(1)', files: [] }).content).toEqual({
      text: 'javascript:alert(1)',
    })
  })
  it('trims over-long text and says so', () => {
    const r = normalizeMaterial({ text: 'x'.repeat(40_000), files: [] })
    expect(r.content.text?.length).toBe(32_000)
    expect(r.notes.join(' ')).toMatch(/32,000/)
  })
})

describe('handleShareTarget (the service worker)', () => {
  const post = (fields: Record<string, string | Blob>, names: Record<string, string> = {}) => {
    const fd = new FormData()
    for (const [k, v] of Object.entries(fields)) {
      if (typeof v === 'string') fd.append(k, v)
      else fd.append(k, v, names[k] ?? 'file.bin')
    }
    return new Request(`https://relay.example.com${SHARE_TARGET_PATH}`, { method: 'POST', body: fd })
  }

  it('keeps the material (files included) and answers 303 /share?pending=<id>', async () => {
    const store = memoryPendingStore()
    const res = await handleShareTarget(
      post(
        {
          title: 'T',
          text: 'body',
          url: 'https://example.com',
          files: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
        },
        { files: 'a.png' },
      ),
      { store, now: () => Date.now() },
    )
    expect(res.status).toBe(303)
    const loc = new URL(res.headers.get('location') ?? '', 'https://relay.example.com')
    expect(loc.pathname).toBe('/share')
    const id = loc.searchParams.get('pending') ?? ''
    expect(id).not.toBe('')
    const kept = await store.get(id)
    expect(kept).toMatchObject({ title: 'T', text: 'body', url: 'https://example.com' })
    expect(kept?.files).toHaveLength(1)
    expect(kept?.files[0]).toMatchObject({ name: 'a.png', type: 'image/png', size: 3 })
  })

  it('a body it cannot read lands on /share?retry=1, never an error page', async () => {
    const res = await handleShareTarget(
      new Request(`https://relay.example.com${SHARE_TARGET_PATH}`, {
        method: 'POST',
        body: 'nope',
        headers: { 'content-type': 'text/plain' },
      }),
      { store: memoryPendingStore(), now: () => 1 },
    )
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/share?retry=1')
  })
})
