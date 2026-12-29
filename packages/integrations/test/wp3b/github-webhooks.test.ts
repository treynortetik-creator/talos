import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getIntegration } from '../../src/index.ts'
import { conn, NOW, raw } from '../wp3/helpers.ts'

const gh = getIntegration('github')
const enc = (s: string) => new TextEncoder().encode(s)
const sign = (secret: string, body: string) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
const req = (body: string, secret = 's3cret', over: Record<string, string> = {}) => ({
  headers: {
    'x-hub-signature-256': sign(secret, body),
    'x-github-event': 'issues',
    'x-github-delivery': 'd-1',
    ...over,
  },
  rawBody: enc(body),
  url: 'https://relay.example.com/hook/github/cn_x',
  now: NOW,
})

describe('github webhook verifier', () => {
  it('matches the published vector (secret "It\'s a Secret to Everybody", body "Hello, World!")', () => {
    const r = gh.verify(
      {
        headers: {
          'x-hub-signature-256': 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17',
          'x-github-event': 'ping',
          'x-github-delivery': 'abc',
        },
        rawBody: enc('Hello, World!'),
        url: 'u',
        now: NOW,
      },
      { secrets: ["It's a Secret to Everybody"], extra: {} },
    )
    expect(r).toEqual({ ok: true, deliveryKey: 'gh:abc' })
  })
  const c = { secrets: ['s3cret'], extra: {} }
  it('rejects a tampered body, wrong secret, missing headers and a bad format', async () => {
    const body = '{"a":1}'
    expect((await gh.verify(req(body), c)).ok).toBe(true)
    expect((await gh.verify({ ...req(body), rawBody: enc(`${body} `) }, c)).ok).toBe(false)
    expect((await gh.verify(req(body, 'other'), c)).ok).toBe(false)
    const { 'x-hub-signature-256': _s, ...noSig } = req(body).headers
    expect(await gh.verify({ ...req(body), headers: noSig }, c)).toEqual({ ok: false, reason: 'missing_header' })
    expect(await gh.verify(req(body, 's3cret', { 'x-hub-signature-256': 'sha1=abc' }), c)).toMatchObject({ ok: false })
    expect(
      await gh.verify(
        req(body, 's3cret', {
          'x-hub-signature-256': sign('s3cret', body).toUpperCase().replace('SHA256=', 'sha256='),
        }),
        c,
      ),
    ).toMatchObject({ ok: true })
  })
})

const me = conn({ integration: 'github', extra: { login: 'octo-owner' } })
const hdr = (event: string, id = 'd-9') => ({ 'x-github-event': event, 'x-github-delivery': id })
const body = (o: unknown) => JSON.stringify(o)
const repo = { full_name: 'example-org/example-repo' }

describe('github webhook normalizer', () => {
  it('review requested for the owner is high priority; for someone else it is dropped', async () => {
    const pr = { title: 'Fix reconnect', number: 41, html_url: 'https://github.com/example-org/example-repo/pull/41' }
    const mine = await gh.normalize(
      raw(
        body({
          action: 'review_requested',
          pull_request: pr,
          requested_reviewer: { login: 'Octo-Owner' },
          sender: { login: 'octocat' },
          repository: repo,
        }),
        hdr('pull_request'),
      ),
      me,
    )
    expect(mine.map((e) => [e.kind, e.priority])).toEqual([['github.review_requested', 'high']])
    const other = await gh.normalize(
      raw(
        body({
          action: 'review_requested',
          pull_request: pr,
          requested_reviewer: { login: 'someone' },
          repository: repo,
        }),
        hdr('pull_request'),
      ),
      me,
    )
    expect(other).toEqual([])
  })

  it('an edited pull request mentions the owner only when the edit added the mention to its text', async () => {
    const pr = {
      title: 'Fix',
      number: 7,
      body: 'cc @octo-owner',
      html_url: 'https://github.com/example-org/example-repo/pull/7',
    }
    const edit = (changes: unknown) =>
      gh.normalize(
        raw(body({ action: 'edited', pull_request: pr, changes, repository: repo }), hdr('pull_request')),
        me,
      )
    expect((await edit({ body: { from: 'cc nobody' } })).map((e) => e.kind)).toEqual(['github.mention'])
    expect(await edit({ body: { from: 'cc @octo-owner' } })).toEqual([])
    expect(await edit({ title: { from: 'Old' } })).toEqual([])
  })
})
