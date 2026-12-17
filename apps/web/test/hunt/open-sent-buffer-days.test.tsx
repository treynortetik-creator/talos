// @vitest-environment jsdom
import type { SentFileT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { useOpenSent } from '../../src/features/files/useOpenSent.ts'
import { noteLimits, resetLimits } from '../../src/features/health/limits.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { setup } from '../cards/helpers.tsx'

afterEach(() => {
  resetLimits()
  vi.unstubAllGlobals()
})

it('a file older than the relay buffer (2 days) but younger than 6 days is checked and asked back from the Mac', async () => {
  noteLimits({ buffer_days: 2 } as never)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 410 })),
  )
  const f: SentFileT = {
    message_id: 'm_01JBF3V7Q8K2M4N6P8R0S20001',
    thread_id: 'general',
    author: 'agent',
    created_at: new Date(Date.now() - 3 * 86_400_000).toISOString(),
    index: 0,
    file: {
      media_id: 'md_01JBF3V7Q8K2M4N6P8R0S20001',
      kind: 'file',
      role: 'attachment',
      mime: 'application/pdf',
      name: 'report.pdf',
      size: 40 * 1_048_576,
      sha256: 'a'.repeat(64),
    },
    removed: false,
  }
  const client = setup()
  const wrapper = ({ children }: { children: ReactNode }) => <ClientProvider client={client}>{children}</ClientProvider>
  const files = [f]
  const { result } = renderHook(() => useOpenSent(files), { wrapper })
  await waitFor(() => expect(result.current.states[`${f.message_id}:0`]).toBe('gone'), { timeout: t(1000) })
})
