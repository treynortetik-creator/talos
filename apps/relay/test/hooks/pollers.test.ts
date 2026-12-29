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
  const f = (async () => {
    const r = replies.shift() ?? { status: 500 }
    return new Response(r.status === 304 ? null : (r.body ?? '[]'), {
      status: r.status ?? 200,
      headers: r.headers ?? {},
    })
  }) as typeof fetch
  return { f }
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
    await githubConn(s)
    s.f.clock.advance(61_000)
    await s.tick()
    const events = s.eventBodies()
    expect(events.map((e) => e.kind)).toEqual(['github.review_requested', 'github.mention']) // "everything else" is off by default
    expect(framesOf(s.f.bus.toBridgeLog, 'hook.event')).toHaveLength(2)
    s.f.clock.advance(61_000)
    await s.tick()
    expect(s.events()).toHaveLength(2) // the repeat was deduped
  })
})

it('continues polling with the working GitHub token after a replacement is refused', async () => {
  const replacement = `ghp_${'b'.repeat(36)}`
  let workingPolls = 0
  const s = setup({
    random: () => 0,
    fetch: (async (_url, init) => {
      const working = new Headers(init?.headers).get('authorization') === `Bearer ${TOKEN}`
      if (!working) return new Response(null, { status: 401 })
      workingPolls++
      return Response.json(workingPolls === 1 ? [] : [notif('2', 'mention', 'After failed save')])
    }) as typeof fetch,
  })
  const c = await githubConn(s)
  const res = await s.api('POST', `/api/connections/${c.id}/credentials`, { fields: { token: replacement } })
  expect(await res.json()).toMatchObject({ ok: false })
  s.f.clock.advance(2 * 3600_000)
  await s.tick()
  expect(s.eventBodies().map((e) => e.title)).toEqual(['After failed save'])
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
