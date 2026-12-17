// @vitest-environment jsdom
import type { SentFileT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { useOpenSent } from '../../src/features/files/useOpenSent.ts'
import { resetLimits } from '../../src/features/health/limits.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { setup } from '../cards/helpers.tsx'
import { statusOf } from '../health/status.ts'

afterEach(() => {
  resetLimits()
  vi.unstubAllGlobals()
})

const DAY = 86_400_000
const fileAged = (days: number, n: string): SentFileT => ({
  message_id: `m_01JBF3V7Q8K2M4N6P8R0S2${n}`,
  thread_id: 'general',
  author: 'agent',
  created_at: new Date(Date.now() - days * DAY).toISOString(),
  index: 0,
  file: {
    media_id: `md_01JBF3V7Q8K2M4N6P8R0S2${n}`,
    kind: 'file',
    role: 'attachment',
    mime: 'application/pdf',
    name: 'report.pdf',
    size: 40 * 1_048_576,
    sha256: 'a'.repeat(64),
  },
  removed: false,
})

/** The Library on a fresh load: nothing else on the page has fetched /api/status or noted the limits. */
function mount(files: SentFileT[], status: () => Response) {
  const probed: string[] = []
  const fetchMock = vi.fn(async (url: string) => {
    if (String(url).includes('/api/status')) return status()
    probed.push(String(url))
    return new Response(null, { status: 410 })
  })
  vi.stubGlobal('fetch', fetchMock)
  const client = setup()
  const wrapper = ({ children }: { children: ReactNode }) => <ClientProvider client={client}>{children}</ClientProvider>
  const hook = renderHook(() => useOpenSent(files), { wrapper })
  return { ...hook, probed }
}

it('fresh load: the Library fetches the relay limits itself, so a 3-day-old file under a 2-day buffer shows as gone', async () => {
  const f = fileAged(3, '0001')
  const { result } = mount([f], () =>
    Response.json(statusOf({ limits: { buffer_days: 2, upload_max_mb: 50 } as never })),
  )
  await waitFor(() => expect(result.current.states[`${f.message_id}:0`]).toBe('gone'), { timeout: t(1000) })
})

it('fresh load, /api/status fails: only what the old 6-day fallback checked is checked, nothing wider', async () => {
  const young = fileAged(3, '0002')
  const old = fileAged(8, '0003')
  const { result, probed } = mount([young, old], () => new Response('no', { status: 500 }))
  await waitFor(() => expect(result.current.states[`${old.message_id}:0`]).toBe('gone'), { timeout: t(1000) })
  expect(result.current.states[`${young.message_id}:0`]).toBeUndefined()
  expect(probed.some((u) => u.includes(young.file.media_id))).toBe(false)
  expect(probed.some((u) => u.includes(old.file.media_id))).toBe(true)
})
