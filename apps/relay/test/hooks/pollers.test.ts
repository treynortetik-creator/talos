import { afterEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { framesOf, setup } from './harness.ts'

afterEach(() => resetAuthImplementation())

const TOKEN = 'ghp_exampletoken0000000000000000000000'
const notif = (id: string, reason: string, title: string, updated = '2026-10-28T14:55:00Z') => ({
  id,
  unread: true,
  reason,
  updated_at: updated,
  subject: { title, url: 'https://api.github.com/repos/example-org/example-repo/pulls/41', type: 'PullRequest' },
  repository: { full_name: 'example-org/example-repo', html_url: 'https://github.com/example-org/example-repo' },
})

type Reply = { status?: number; body?: string; headers?: Record<string, string> }
function scripted(replies: Reply[]) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = []
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> })
    const r = replies.shift() ?? { status: 500 }
    return new Response(r.status === 304 ? null : (r.body ?? '[]'), {
      status: r.status ?? 200,
      headers: r.headers ?? {},
    })
  }) as typeof fetch
  return { f, calls }
}

async function githubConn(s: ReturnType<typeof setup>) {
  const c = await s.create('github')
  // credentials route does the first poll; give the scripted fetch an empty answer for it
  await s.api('POST', `/api/connections/${c.id}/credentials`, { fields: { token: TOKEN } })
  return c
}

describe('github notification poller in the relay', () => {
  it('polls on the tick, turns notifications into events, and stores each once', async () => {
    const fx = scripted([
      { body: '[]', headers: { 'x-poll-interval': '60' } }, // credentials check
      {
        body: JSON.stringify([
          notif('1', 'review_requested', 'Fix backoff'),
          notif('2', 'mention', 'Look at this'),
          notif('3', 'subscribed', 'chatter'),
        ]),
        headers: { 'x-poll-interval': '60', 'last-modified': 'Wed, 28 Oct 2026 14:55:00 GMT' },
      },
      { body: JSON.stringify([notif('1', 'review_requested', 'Fix backoff')]), headers: { 'x-poll-interval': '60' } }, // same item again
    ])
    const s = setup({ fetch: fx.f, random: () => 0 })
    const c = await githubConn(s)
    s.f.clock.advance(61_000)
    await s.tick()
    const events = s.eventBodies()
    expect(events.map((e) => e.kind)).toEqual(['github.review_requested', 'github.mention']) // "everything else" is off by default
    expect(events[0].url).toBe('https://github.com/example-org/example-repo/pull/41')
    expect(framesOf(s.f.bus.toBridgeLog, 'hook.event')).toHaveLength(2)
    expect(s.f.push.intents).toHaveLength(1) // one push per batch
    s.f.clock.advance(61_000)
    await s.tick()
    expect(s.events()).toHaveLength(2) // the repeat was deduped
    const got = (await (await s.api('GET', `/api/connections/${c.id}`)).json()) as {
      received_24h: number
      kept_24h: number
    }
    expect(got).toMatchObject({ received_24h: 4, kept_24h: 2 })
  })
})

describe('rss poller in the relay', () => {
  const feed = (items: string[]) =>
    `<?xml version="1.0"?><rss version="2.0"><channel><title>Example Blog</title><link>https://example.com/</link><description>d</description>${items
      .map(
        (g) =>
          `<item><title>Post ${g}</title><link>https://example.com/p/${g}</link><guid>${g}</guid><description>about ${g}</description></item>`,
      )
      .join('')}</channel></rss>`

  it('the first poll marks everything seen; later posts arrive as low-priority events', async () => {
    const fx = scripted([{ body: feed(['a', 'b']) }, { body: feed(['a', 'b']) }, { body: feed(['c', 'a', 'b']) }])
    const s = setup({ fetch: fx.f, random: () => 0 })
    const c = await s.create('rss', { fields: { feed_url: 'https://example.com/feed.xml' } })
    await s.tick()
    expect(s.events()).toHaveLength(0)
    s.f.clock.advance(31 * 60_000)
    await s.tick()
    expect(s.events()).toHaveLength(0)
    s.f.clock.advance(31 * 60_000)
    await s.tick()
    const ev = s.eventBodies()
    expect(ev).toHaveLength(1)
    expect(ev[0]).toMatchObject({ kind: 'rss.item', title: 'Post c', priority: 'low', url: 'https://example.com/p/c' })
    expect(s.f.push.intents).toEqual([]) // low priority: shown, never pushed
    expect(c.id).toBeDefined()
  })
})

it('continues polling with the working GitHub token after a replacement is refused', async () => {
  const replacement = 'ghp_' + 'b'.repeat(36)
  const attempts: string[] = []
  let workingPolls = 0
  const s = setup({
    random: () => 0,
    fetch: (async (_url, init) => {
      const working = new Headers(init?.headers).get('authorization') === 'Bearer ' + TOKEN
      attempts.push(working ? 'working' : 'replacement')
      if (!working) return new Response(null, { status: 401 })
      workingPolls++
      return Response.json(workingPolls === 1 ? [] : [notif('2', 'mention', 'After failed save')])
    }) as typeof fetch,
  })
  const c = await githubConn(s)
  expect(workingPolls).toBe(1)
  const res = await s.api('POST', `/api/connections/${c.id}/credentials`, { fields: { token: replacement } })
  expect(await res.json()).toMatchObject({ ok: false, detail: 'GitHub answered 401. Talos uses your old key again.' })
  s.f.clock.advance(2 * 3600_000)
  await s.tick()
  expect(attempts).toHaveLength(3)
  expect({ lastToken: attempts.at(-1), titles: s.eventBodies().map((e) => e.title) }).toEqual({
    lastToken: 'working',
    titles: ['After failed save'],
  })
})

it('keeps a new GitHub token that GitHub only had no time to check', async () => {
  const used: Array<string | null> = []
  let busy = false
  const s = setup({
    random: () => 0,
    fetch: (async (_url, init) => {
      used.push(new Headers(init?.headers).get('authorization'))
      return busy ? new Response(null, { status: 403, headers: { 'retry-after': '60' } }) : Response.json([])
    }) as typeof fetch,
  })
  const c = await githubConn(s)
  busy = true
  const token = `ghp_${'b'.repeat(36)}`
  // ok: the wizard deletes the connection of a key that is answered with a refusal. The second time it is the same key.
  for (const _ of [1, 2]) {
    const res = await s.api('POST', `/api/connections/${c.id}/credentials`, { fields: { token } })
    expect(await res.json()).toMatchObject({ ok: true, detail: expect.stringContaining('saved but not checked yet') })
  }
  busy = false
  s.f.clock.advance(2 * 3600_000)
  await s.tick()
  expect(used).toEqual([TOKEN, token, token, token].map((t) => `Bearer ${t}`))
})

it('keeps a deleted connection out of poll storage after an in-flight response', async () => {
  let started!: () => void
  const startedP = new Promise<void>((r) => {
    started = r
  })
  let respond!: (r: Response) => void
  const responseP = new Promise<Response>((r) => {
    respond = r
  })
  const s = setup({
    fetch: (async () => {
      started()
      return responseP
    }) as typeof fetch,
  })
  const c = await s.create('github', { fields: { token: TOKEN } })
  const polling = s.tick()
  await startedP
  expect((await s.api('DELETE', `/api/connections/${c.id}`)).status).toBe(204)
  respond(Response.json([notif('1', 'mention', 'Late result')]))
  await polling
  s.f.clock.advance(40 * 86_400_000)
  await s.tick()
  expect(s.count('hooks_connections')).toBe(0)
  expect(s.count('hooks_poll_state')).toBe(0)
})

it('leaves the inbox unchanged when a scheduled poll completes after pause', async () => {
  let startedResolve = () => {}
  const started = { promise: new Promise<void>((r) => (startedResolve = r)), resolve: () => startedResolve() }
  let answerResolve: (r: Response) => void = () => {}
  const answer = {
    promise: new Promise<Response>((r) => (answerResolve = r)),
    resolve: (r: Response) => answerResolve(r),
  }
  let calls = 0
  const s = setup({
    fetch: async () => {
      if (++calls === 1) return new Response('[]')
      started.resolve()
      return answer.promise
    },
  })
  const c = await githubConn(s)
  s.f.clock.advance(3600_000)
  const tick = s.tick()
  await started.promise
  const paused = await s.api('PATCH', `/api/connections/${c.id}`, { status: 'paused' })
  expect(await paused.json()).toMatchObject({ status: 'paused' })
  answer.resolve(new Response(JSON.stringify([notif('3', 'mention', 'After pause')])))
  await tick
  expect(s.eventBodies().map((e) => e.title)).toEqual([])
})

describe('polling that stops', () => {
  it('ten failures in a row pause the connection and leave a system item', async () => {
    const fx = scripted([{ body: '[]' }, ...Array.from({ length: 20 }, () => ({ status: 401 }))])
    const s = setup({ fetch: fx.f, random: () => 0 })
    const c = await githubConn(s)
    for (let i = 0; i < 12; i++) {
      s.f.clock.advance(2 * 3600_000) // always past the backoff
      await s.tick()
    }
    const got = (await (await s.api('GET', `/api/connections/${c.id}`)).json()) as { status: string }
    expect(got.status).toBe('paused')
    const items = s.eventBodies()
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ kind: 'generic.event', title: 'GitHub polling paused', priority: 'high' })
    expect(items[0].summary).toBe('GitHub polling paused: GitHub answered 401. Re-paste the token.')
    expect(JSON.stringify(s.f.logs)).not.toContain(TOKEN)
    const calls = fx.calls.length
    s.f.clock.advance(2 * 3600_000)
    await s.tick()
    expect(fx.calls).toHaveLength(calls) // paused: no more polls
  })

  it('a work account the owner switched off is not asked again', async () => {
    const calls: string[] = []
    const f = (async (url: string | URL | Request) => {
      const u = String(url)
      calls.push(u)
      const ids = { cloudId: '11111111-2222-3333-4444-555555555555', accountId: 'me' }
      return new Response(JSON.stringify(/tenant_info|myself/.test(u) ? ids : { issues: [] }))
    }) as typeof fetch
    const s = setup({
      fetch: f,
      random: () => 0,
      config: (c) => {
        c.threads.push({ ...(c.threads[0] as (typeof c.threads)[number]), id: 'work', name: 'Work' })
        c.work.thread = 'work'
        c.work.enabled = ['jira']
      },
    })
    const c = await s.create('jira')
    const fields = { site: 'example.atlassian.net', email: 'alex@example.com', token: 'tok_example_0000' }
    await s.api('POST', `/api/connections/${c.id}/credentials`, { fields })
    const saved = calls.length
    s.f.clock.advance(10 * 60_000)
    await s.tick()
    const before = calls.length
    expect(before).toBeGreaterThan(saved) // on: asked every few minutes
    s.config((cfg) => {
      cfg.work.enabled = []
    })
    s.f.clock.advance(10 * 60_000)
    await s.tick()
    expect(calls).toHaveLength(before)
  })
})
