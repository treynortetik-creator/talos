// "Why was that push plain?", the web half: one short line under the iPhone notifications row that names the cause of the
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NativePushRow } from '../../src/features/pwa/NativePushRow.tsx'
import { resetNativePushForTests, useNativePush } from '../../src/features/pwa/nativePush.ts'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createHttp } from '../../src/lib/http.ts'

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
)

const AT = '2026-11-27T10:00:00.000Z'

beforeEach(() => {
  resetNativePushForTests()
  useNativePush.setState({ view: { kind: 'checking' }, busy: false, note: null, rich: null, pendingRevoke: false })
})
afterEach(cleanup)

function shell(plugin: Record<string, unknown> = {}) {
  return {
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        TalosPush: {
          getStatus: async () => ({ permission: 'granted' }),
          addListener: async () => ({ remove: () => {} }),
          ...plugin,
        },
      },
    },
  }
}

function relay(last: unknown) {
  return createHttp((async (url: RequestInfo | URL) => {
    const path = String(url)
    if (path === '/api/push/apns')
      return Response.json({ configured: true, registered: true, ...(last ? { last } : {}) })
    return new Response(null, { status: 404 })
  }) as unknown as typeof fetch)
}

async function row(http: ReturnType<typeof relay>, scope: unknown) {
  const client = createFakeClient() as unknown as TalosClient
  render(
    <ClientProvider client={client}>
      <NativePushRow http={http} scope={scope} />
    </ClientProvider>,
  )
  await screen.findByText('On')
}

describe('the line under the iPhone notifications row', () => {
  it('names the cause of the last plain push', async () => {
    await row(relay({ rich: false, reason: 'too_big', at: AT }), shell())
    expect((await screen.findByTestId('native-push-last')).textContent).toBe(
      'Last push was plain: the message was too long to send with its text.',
    )
  })

  it('says the last push showed its text', async () => {
    await row(relay({ rich: true, at: AT }), shell())
    expect((await screen.findByTestId('native-push-last')).textContent).toBe('Last push showed its text.')
  })
})
