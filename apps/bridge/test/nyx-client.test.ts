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

function memStore(): SecretStore & { items: Map<string, string>; slowSet?: Promise<void>; onSet?: () => void } {
  const items = new Map<string, string>()
  const s = {
    backend: 'file_0600' as const,
    strength: 'file' as const,
    items,
    slowSet: undefined as Promise<void> | undefined,
    /** Called as a write starts, before the gate: lets a test act while the write is still in flight. */
    onSet: undefined as (() => void) | undefined,
    get: async (sv: string, a: string) => items.get(`${sv}/${a}`),
    set: async (sv: string, a: string, v: string) => {
      s.onSet?.()
      const gate = s.slowSet
      s.slowSet = undefined // one write is held, the ones after it are not
      await gate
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
    refreshCalls: 0,
    tokenGate: undefined as Promise<void> | undefined,
    onFetch: undefined as ((u: URL) => void) | undefined,
    tokenStatus: 200,
    searchHang: false,
    expireAccess() {
      live = { ...live, access: 'at-expired' }
    },
    /** Resolves once `pred` holds for the requests seen so far (checked at each request). */
    waitFor(pred: (r: Req[]) => boolean) {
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
      f.onFetch?.(u)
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
        f.refreshCalls++
        if (revoked || used.has(form.refresh_token ?? '') || form.refresh_token !== live.refresh) {
          revoked = true // reuse of a spent refresh token revokes the whole family
          return json({ error: 'invalid_grant' }, 400)
        }
        used.add(live.refresh)
        const minted = json(f.mint())
        await f.tokenGate // held after Nyx rotated: the reply is what is late
        return minted
      }
      if (f.searchHang) throw new DOMException('timed out', 'TimeoutError')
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
            { id: 'p2', title: 'Policy', scope: 'company', team_name: null, citation: `${ISS}/page/p2`, snippet: 'x' },
            { id: 'p3', title: 'Odd', scope: 'galaxy', team_name: null, citation: `${ISS}/page/p3`, snippet: 'x' },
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
  test('sends nyx.connect with a 256-bit state and returns an S256 PKCE authorize address for the relay callback', async () => {
    const t = setup()
    const r = await t.client.signIn()
    const c = t.sent[0] as Record<string, string>
    expect(c.type).toBe('nyx.connect')
    expect(c.consumer).toBe('memory')
    expect(c.client_id).toBe('client-1')
    expect(c.issuer).toBe(ISS)
    expect(c.state).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(Object.keys(c).sort()).toEqual(['client_id', 'consumer', 'id', 'issuer', 'state', 'ts', 'type', 'v'])
    const u = new URL(r.url as string)
    expect(u.origin + u.pathname).toBe(`${ISS}/authorize`)
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      response_type: 'code',
      client_id: 'client-1',
      redirect_uri: `${RELAY}/oauth/nyx`,
      code_challenge_method: 'S256',
      state: c.state,
      resource: `${ISS}/mcp`,
      scope: 'pages:read',
    })
    const reg = t.nyx.reqs.find((q) => q.url.endsWith('/register'))
    expect(reg).toBeDefined()
  })

  test('each sign-in has its own state and verifier', async () => {
    const t = setup()
    await t.client.signIn()
    await t.client.signIn()
    expect((t.sent[0] as { state: string }).state).not.toBe((t.sent[1] as { state: string }).state)
  })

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

  test('a sign-in that waits past five minutes is gone', async () => {
    let now = 1_000_000
    const t = setup({ now: () => now })
    await t.client.signIn()
    now += 5 * 60_000 + 1 // timing-ok: a fake clock, not a wait
    await t.client.onCallback({ state: (t.sent[0] as { state: string }).state, code: 'code-1', iss: ISS })
    expect(t.store.items.size).toBe(0)
  })

  test('without a Nyx address it is not available and nothing is sent', async () => {
    const t = setup({ nyxUrl: () => undefined })
    expect(t.client.available).toBe(false)
    expect((await t.client.signIn()).state).toBe('unavailable')
    expect(t.sent).toHaveLength(0)
  })
})

describe('search and open', () => {
  test('search sends the bearer token with a time bound and keeps only items with a known scope', async () => {
    const t = setup()
    await signedIn(t)
    const r = await t.client.search(QUERY)
    expect(r.state).toBe('ok')
    expect(r.items?.map((i) => [i.id, i.scope, i.team_name])).toEqual([
      ['p1', 'team', 'Atlas'],
      ['p2', 'company', null],
    ])
    const q = t.nyx.reqs.filter((x) => x.url.includes('/read/search')).at(-1)
    expect(q?.headers.authorization).toBe('Bearer at-1')
    expect(new URL(q?.url as string).searchParams.get('q')).toBe(QUERY)
    expect(q?.signal).toBeInstanceOf(AbortSignal)
  })

  test('a Nyx that does not answer gives the timeout state and keeps the grant', async () => {
    const t = setup()
    await signedIn(t)
    t.nyx.searchHang = true
    expect((await t.client.search(QUERY)).state).toBe('timeout')
    expect((await t.client.open('p1')).state).toBe('timeout')
    expect((await t.client.status()).state).toBe('signed_in')
  })

  test('open returns the page, and a 404 is "gone"', async () => {
    const t = setup()
    await signedIn(t)
    const ok = await t.client.open('p1')
    expect(ok).toMatchObject({ state: 'ok', page: { id: 'p1', scope: 'mine', version: 2 } })
    expect((await t.client.open('gone')).state).toBe('gone')
  })

  test('with no grant a search says signed out and calls nothing', async () => {
    const t = setup()
    expect((await t.client.search(QUERY)).state).toBe('signed_out')
    expect(t.nyx.reqs).toHaveLength(0)
  })

  test('a grant made for another Nyx address is not used', async () => {
    let url = ISS
    const t = setup({ nyxUrl: () => url })
    await signedIn(t)
    url = 'https://other.example.com'
    expect((await t.client.status()).state).toBe('signed_out')
  })
})

describe('refresh', () => {
  test('a 401 refreshes once, stores the rotated token before the retry, and the retry works', async () => {
    const t = setup()
    await signedIn(t)
    t.nyx.expireAccess()
    const r = await t.client.search(QUERY)
    expect(r.state).toBe('ok')
    expect(t.nyx.refreshCalls).toBe(1)
    expect(JSON.parse([...t.store.items.values()][0] as string)).toMatchObject({
      access_token: 'at-2',
      refresh_token: 'rt-2',
    })
    const last = t.nyx.reqs.filter((x) => x.url.includes('/read/search')).at(-1)
    expect(last?.headers.authorization).toBe('Bearer at-2')
  })

  test('the rotated token is on disk before the retry is made', async () => {
    const t = setup()
    await signedIn(t)
    t.nyx.expireAccess()
    t.store.slowSet = new Promise<void>((r) => setTimeout(r, 10)) // a disk that takes a moment
    const stored = () => JSON.parse([...t.store.items.values()][0] as string).refresh_token
    let atRetry = ''
    void t.nyx
      .waitFor((r) => r.some((x) => x.headers.authorization === 'Bearer at-2'))
      .then(() => {
        atRetry = stored()
      })
    expect((await t.client.search(QUERY)).state).toBe('ok')
    expect(atRetry).toBe('rt-2')
  })

  test('two searches at once share ONE refresh, so the family is not revoked', async () => {
    const t = setup()
    await signedIn(t)
    t.nyx.expireAccess()
    let open = () => {}
    t.nyx.tokenGate = new Promise<void>((r) => (open = r))
    const both = Promise.all([t.client.search(QUERY), t.client.search(QUERY)])
    while (t.nyx.reqs.filter((x) => x.url.includes('/read/search')).length < 2)
      await new Promise((r) => setTimeout(r, 1))
    open()
    const [a, b] = await both
    expect([a.state, b.state]).toEqual(['ok', 'ok'])
    expect(t.nyx.refreshCalls).toBe(1)
    expect((await t.client.search(QUERY)).state).toBe('ok')
  })

  test('a caller that held the old token after the refresh finished uses the new one, with no second refresh', async () => {
    const t = setup()
    await signedIn(t)
    t.nyx.expireAccess()
    await t.client.search(QUERY)
    const late = (t.client as unknown as { refresh(stale: string): Promise<unknown> }).refresh('at-expired')
    expect(await late).toBe('at-2')
    expect(t.nyx.refreshCalls).toBe(1)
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

  test('a refresh that cannot reach Nyx is a timeout and does not throw away a grant that may still be good', async () => {
    const t = setup()
    await signedIn(t)
    t.nyx.expireAccess()
    t.nyx.tokenStatus = 503
    expect((await t.client.search(QUERY)).state).toBe('timeout')
    expect(t.store.items.size).toBe(1)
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

  /** The refresh has been answered and its write is in flight (held by the store). */
  const heldWrite = async (t: ReturnType<typeof setup>) => {
    await signedIn(t)
    t.nyx.expireAccess()
    let release = () => {}
    t.store.slowSet = new Promise<void>((r) => {
      release = r
    })
    const writing = new Promise<void>((r) => {
      t.store.onSet = r
    })
    const search = t.client.search(QUERY)
    await writing
    t.store.onSet = undefined
    return { search, release }
  }

  test('signing out while the rotated grant is being written stays signed out', async () => {
    const t = setup()
    const { search, release } = await heldWrite(t)
    const out = t.client.signOut()
    await new Promise((r) => setTimeout(r, 10)) // a slow store: the held write is still not done
    release()
    await Promise.all([search, out])
    expect(t.store.items.size).toBe(0)
    expect((await t.client.status()).state).toBe('signed_out')
  })

  test('a new sign-in while the rotated grant is being written keeps the new grant', async () => {
    const t = setup()
    const { search, release } = await heldWrite(t)
    const again = signedIn(t)
    await t.nyx.waitFor((r) => r.filter((x) => x.form.grant_type === 'authorization_code').length >= 2)
    await new Promise((r) => setTimeout(r, 10)) // a slow store: the held write is still not done
    release()
    await Promise.all([search, again])
    expect(JSON.parse([...t.store.items.values()][0] as string).access_token).toBe('at-3')
  })

  test('a new sign-in while a refresh is held keeps the new grant', async () => {
    const t = setup()
    const { search, release } = await held(t)
    await signedIn(t) // a second sign-in: its own state and challenge
    const fresh = [...t.store.items.values()][0]
    release()
    await search
    expect([...t.store.items.values()][0]).toBe(fresh)
  })
})

describe('time limits', () => {
  test('a refresh that Nyx answers 408 or 429 keeps the grant, like a 5xx', async () => {
    for (const status of [408, 429]) {
      const t = setup()
      await signedIn(t)
      t.nyx.expireAccess()
      t.nyx.tokenStatus = status
      expect((await t.client.search(QUERY)).state).toBe('timeout')
      expect(t.store.items.size).toBe(1)
    }
  })

  test('one deadline covers search, refresh and retry: no retry once it has passed', async () => {
    let now = 1_000_000
    const t = setup({ now: () => now })
    await signedIn(t)
    t.nyx.expireAccess()
    t.nyx.onFetch = () => {
      now += 13_000 // timing-ok: a fake clock, not a wait
    }
    const before = t.nyx.reqs.filter((x) => x.url.includes('/read/search')).length
    expect((await t.client.search(QUERY)).state).toBe('timeout')
    expect(t.nyx.reqs.filter((x) => x.url.includes('/read/search')).length - before).toBe(1)
  })
})

describe('sign out and logs', () => {
  test('sign out deletes the grant and asks Nyx to revoke it', async () => {
    const t = setup()
    await signedIn(t)
    expect((await t.client.signOut()).state).toBe('signed_out')
    expect(t.store.items.size).toBe(0)
    expect(t.nyx.reqs.some((q) => q.url.endsWith('/revoke') && q.form.token === 'rt-1')).toBe(true)
  })

  test('no snippet, page body, query, code or token reaches a log line, whatever happens', async () => {
    const t = setup()
    await signedIn(t)
    await t.client.search(QUERY)
    await t.client.open('p1')
    await t.client.open('gone')
    t.nyx.expireAccess()
    t.nyx.tokenStatus = 400
    await t.client.search(QUERY)
    t.nyx.searchHang = true
    await t.client.search(QUERY)
    const all = t.logs.join('\n')
    for (const secret of [SNIPPET, QUERY, 'code-1', 'at-1', 'rt-1', 'at-2', 'rt-2']) expect(all).not.toContain(secret)
  })

  test('the frame handler answers each op and refuses a search or open without its field', async () => {
    const t = setup()
    await signedIn(t)
    expect((await t.client.handle({ op: 'status' })).state).toBe('signed_in')
    expect((await t.client.handle({ op: 'search', q: QUERY })).state).toBe('ok')
    expect((await t.client.handle({ op: 'open', page_id: 'p1' })).state).toBe('ok')
    expect((await t.client.handle({ op: 'search' })).state).toBe('unavailable')
    expect((await t.client.handle({ op: 'open' })).state).toBe('unavailable')
    expect((await t.client.handle({ op: 'signout' })).state).toBe('signed_out')
  })
})
