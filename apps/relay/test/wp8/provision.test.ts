import { afterEach, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { credsFor } from '../../src/hooks/store.ts'
import { setup } from '../hooks/harness.ts'

afterEach(() => resetAuthImplementation())
it('Calendly forgets the setup token after registration', async () => {
  const fetch = (async (url: string) => {
    if (url.endsWith('/users/me'))
      return new Response(JSON.stringify({ resource: { uri: 'u', current_organization: 'o' } }), { status: 200 })
    return new Response('{}', { status: 201 })
  }) as unknown as typeof globalThis.fetch
  const s = setup({ fetch })
  const conn = await s.create('calendly')
  const res = await s.api('POST', `/api/connections/${conn.id}/credentials`, {
    fields: { token: 'tok_secret_value' },
  })
  expect(await res.json()).toMatchObject({ ok: true })
  expect(credsFor(s.rt, conn.id).token).toBeUndefined()
})

for (const integration of ['linear', 'calendly'] as const) {
  it(`${integration} refuses redirects and discards setup credentials`, async () => {
    const redirects: RequestRedirect[] = []
    const s = setup({
      fetch: (async (_url, init) => {
        redirects.push(init?.redirect ?? 'follow')
        return new Response(null, { status: 307, headers: { location: 'https://other.example.com/' } })
      }) as typeof fetch,
    })
    const conn = await s.create(integration)
    const fields = integration === 'linear' ? { api_key: `lin_api_${'c'.repeat(24)}` } : { token: 'tok_secret_value' }
    const res = await s.api('POST', `/api/connections/${conn.id}/credentials`, { fields })
    expect(await res.json()).toMatchObject({ ok: false })
    expect(redirects.length).toBeGreaterThan(0)
    expect(redirects).not.toContain('follow')
    expect(credsFor(s.rt, conn.id)[integration === 'linear' ? 'api_key' : 'token']).toBeUndefined()
  })
}
