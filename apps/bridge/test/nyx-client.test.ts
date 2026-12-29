// The Mac's Nyx client for the Memory view: PKCE sign-in through the relay, the grant kept in the secret store, bounded
// search and open, and one shared refresh. Nyx and the relay are fakes; the fake Nyx refuses what the real one refuses
// (a wrong verifier, an old refresh token, which revokes the whole family).
import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import type { SecretStore } from '@talos-app/protocol'
import { NyxClient, type NyxDeps } from '../src/nyx-signin.ts'

const ISS = 'https://nyx.example.com'
const RELAY = 'https://relay.example.com'
const SNIPPET = 'zebra-snippet-text'
const QUERY = 'quokka-query'
const S256 = (v: string) => createHash('sha256').update(v).digest('base64url')

function memStore(): SecretStore & { items: Map<string, string> } {
  const items = new Map<string, string>()
  const s = {
    backend: 'file_0600' as const,
    strength: 'file' as const,
    items,
    get: async (sv: string, a: string) => items.get(`${sv}/${a}`),
    set: async (sv: string, a: string, v: string) => {
      items.set(`${sv}/${a}`, v)
    },
    delete: async (sv: string, a: string) => void items.delete(`${sv}/${a}`),
    has: async (sv: string, a: string) => items.has(`${sv}/${a}`),
  }
  return s
}

type Req = {
  url: string
  method: string
  headers: Record<string, string>
  form: Record<string, string>
  signal?: AbortSignal
}

/** A Nyx that mints tokens, rotates refresh tokens and revokes the family when an old one comes back. */
function fakeNyx() {
  const reqs: Req[] = []
  let n = 0
  let live = { access: 'at-0', refresh: 'rt-0' }
  const used = new Set<string>()
  let revoked = false
  let challenge = ''
  const waiters: Array<() => boolean> = []
  const f = {
    reqs,
    tokenGate: undefined as Promise<void> | undefined,
    tokenStatus: 200,
    expireAccess() {
      live = { ...live, access: 'at-expired' }
    },
    /** Resolves once `pred` holds for the requests seen so far (checked at each request). */
    waitFor(pred: (r: Req[]) => boolean) {
      if (pred(reqs)) return Promise.resolve()
      return new Promise<void>((resolve) =>
        waiters.push(() => {
          if (!pred(reqs)) return false
          resolve()
          return true
        }),
      )
    },
    mint() {
      n++
      live = { access: `at-${n}`, refresh: `rt-${n}` }
      return { access_token: live.access, refresh_token: live.refresh, token_type: 'Bearer', expires_in: 900 }
    },
    fetch: (async (url: string, init: RequestInit = {}) => {
      const u = new URL(url)
      const headers = (init.headers ?? {}) as Record<string, string>
      const form =
        typeof init.body === 'string' && !init.body.startsWith('{')
          ? Object.fromEntries(new URLSearchParams(init.body))
          : {}
      reqs.push({ url, method: init.method ?? 'GET', headers, form, signal: init.signal as AbortSignal | undefined })
      for (const w of [...waiters]) if (w()) waiters.splice(waiters.indexOf(w), 1)
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status })
      if (u.pathname === '/register') return json({ client_id: 'client-1' }, 201)
      if (u.pathname === '/revoke') return new Response('', { status: 200 })
      if (u.pathname === '/token') {
        if (f.tokenStatus !== 200) return json({ error: 'invalid_grant' }, f.tokenStatus)
        if (form.grant_type === 'authorization_code') {
          if (form.code !== 'code-1' || S256(form.code_verifier ?? '') !== challenge)
            return json({ error: 'invalid_grant' }, 400)
          return json(f.mint())
        }
        if (revoked || used.has(form.refresh_token ?? '') || form.refresh_token !== live.refresh) {
          revoked = true // reuse of a spent refresh token revokes the whole family
          return json({ error: 'invalid_grant' }, 400)
        }
        used.add(live.refresh)
        const minted = json(f.mint())
        await f.tokenGate // held after Nyx rotated: the reply is what is late
        return minted
      }
      if (revoked || headers.authorization !== `Bearer ${live.access}`) return json({ error: 'invalid_token' }, 401)
      if (u.pathname === '/read/search') {
        return json({
          items: [
            {
              id: 'p1',
              title: 'Juniper',
              scope: 'team',
              team_name: 'Atlas',
              citation: `${ISS}/page/p1`,
              snippet: SNIPPET,
            },
          ],
          next_cursor: null,
        })
      }
      if (u.searchParams.get('id') === 'gone') return json({ error: 'not_found' }, 404)
      return json({
        id: 'p1',
        title: 'Juniper',
        scope: 'mine',
        team_name: null,
        citation: `${ISS}/page/p1`,
        body: `# ${SNIPPET}`,
        source: null,
        version: 2,
      })
    }) as unknown as typeof fetch,
    setChallenge(c: string) {
      challenge = c
    },
  }
  return f
}

function setup(over: Partial<NyxDeps> = {}) {
  const nyx = fakeNyx()
  const store = memStore()
  const sent: Array<Record<string, unknown>> = []
  const logs: string[] = []
  const log = (m: string, f?: Record<string, unknown>) => void logs.push(JSON.stringify([m, f ?? {}]))
  const client = new NyxClient({
    nyxUrl: () => `${ISS}/`,
    relayUrl: () => RELAY,
    secrets: async () => store,
    send: (f) => {
      sent.push(f as Record<string, unknown>)
      return true
    },
    fetch: nyx.fetch,
    now: () => 1_000_000,
    log: { warn: log, info: log },
    ...over,
  })
  return { nyx, store, sent, logs, client }
}

/** Signs in through the fakes: returns the state the relay would hand back. */
async function signedIn(t: ReturnType<typeof setup>) {
  const r = await t.client.signIn()
  const state = (t.sent.at(-1) as { state: string }).state
  t.nyx.setChallenge(new URL(r.url as string).searchParams.get('code_challenge') as string)
  await t.client.onCallback({ state, code: 'code-1', iss: ISS })
  return state
}

describe('sign-in', () => {
  test('a callback with the wrong state or the wrong issuer is refused and the right one still works', async () => {
    const t = setup()
    const r = await t.client.signIn()
    const state = (t.sent[0] as { state: string }).state
    t.nyx.setChallenge(new URL(r.url as string).searchParams.get('code_challenge') as string)
    await t.client.onCallback({ state: 'W'.repeat(43), code: 'code-1', iss: ISS })
    await t.client.onCallback({ state, code: 'code-1', iss: 'https://evil.example.com' })
    expect(t.nyx.reqs.filter((q) => q.url.endsWith('/token'))).toHaveLength(0)
    expect(t.store.items.size).toBe(0)
    await t.client.onCallback({ state, code: 'code-1', iss: ISS })
    expect(t.store.items.size).toBe(1)
  })

  test('the exchange sends the verifier that matches the challenge and stores the grant, never the verifier', async () => {
    const t = setup()
    await signedIn(t)
    const ex = t.nyx.reqs.find((q) => q.form.grant_type === 'authorization_code')
    expect(ex?.form).toMatchObject({
      code: 'code-1',
      client_id: 'client-1',
      redirect_uri: `${RELAY}/oauth/nyx`,
      resource: `${ISS}/mcp`,
    })
    const [stored] = [...t.store.items.values()]
    expect(JSON.parse(stored as string)).toMatchObject({
      access_token: 'at-1',
      refresh_token: 'rt-1',
      client_id: 'client-1',
      issuer: ISS,
    })
    expect(stored).not.toContain(ex?.form.code_verifier as string)
    expect((await t.client.status()).state).toBe('signed_in')
  })

  test('a state is used once: the same callback again does nothing', async () => {
    const t = setup()
    const state = await signedIn(t)
    await t.client.onCallback({ state, code: 'code-1', iss: ISS })
    expect(t.nyx.reqs.filter((q) => q.form.grant_type === 'authorization_code')).toHaveLength(1)
  })
})

describe('search and open', () => {
  test('a grant made for another Nyx address is not used', async () => {
    let url = ISS
    const t = setup({ nyxUrl: () => url })
    await signedIn(t)
    url = 'https://other.example.com'
    expect((await t.client.status()).state).toBe('signed_out')
  })
})

describe('refresh', () => {
  test('two searches at once share ONE refresh, so the family is not revoked', async () => {
    const t = setup()
    await signedIn(t)
    t.nyx.expireAccess()
    let open = () => {}
    t.nyx.tokenGate = new Promise<void>((r) => (open = r))
    const both = Promise.all([t.client.search(QUERY), t.client.search(QUERY)])
    await t.nyx.waitFor((r) => r.filter((x) => x.url.includes('/read/search')).length === 2)
    open()
    const [a, b] = await both
    expect([a.state, b.state]).toEqual(['ok', 'ok'])
    expect((await t.client.search(QUERY)).state).toBe('ok')
  })

  test('a refresh that Nyx refuses means signed out: the grant is cleared and the owner is told to sign in again', async () => {
    const t = setup()
    await signedIn(t)
    t.nyx.expireAccess()
    t.nyx.tokenStatus = 400
    expect((await t.client.search(QUERY)).state).toBe('expired')
    expect(t.store.items.size).toBe(0)
    expect((await t.client.status()).state).toBe('signed_out')
    expect((await t.client.search(QUERY)).state).toBe('signed_out')
  })
})

describe('a refresh in flight when the owner signs out or in again', () => {
  const held = async (t: ReturnType<typeof setup>) => {
    await signedIn(t)
    t.nyx.expireAccess()
    let release = () => {}
    t.nyx.tokenGate = new Promise<void>((r) => {
      release = r
    })
    const search = t.client.search(QUERY)
    await t.nyx.waitFor((r) => r.some((x) => x.form.grant_type === 'refresh_token'))
    return { search, release }
  }

  test('signing out while a refresh is held stays signed out', async () => {
    const t = setup()
    const { search, release } = await held(t)
    await t.client.signOut()
    release()
    expect((await search).state).not.toBe('ok')
    expect(t.store.items.size).toBe(0)
    expect((await t.client.status()).state).toBe('signed_out')
  })
})

describe('sign out and logs', () => {
  test('no snippet, page body, query, code or token reaches a log line, whatever happens', async () => {
    const t = setup()
    await signedIn(t)
    await t.client.search(QUERY)
    await t.client.open('p1')
    await t.client.open('gone')
    t.nyx.expireAccess()
    t.nyx.tokenStatus = 400
    await t.client.search(QUERY)
    await t.client.search(QUERY)
    const all = t.logs.join('\n')
    for (const secret of [SNIPPET, QUERY, 'code-1', 'at-1', 'rt-1', 'at-2', 'rt-2']) expect(all).not.toContain(secret)
  })
})
