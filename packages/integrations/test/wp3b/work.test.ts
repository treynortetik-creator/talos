import { createHmac } from 'node:crypto'
import { NormalizedEvent } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { getIntegration } from '../../src/index.ts'
import { validSite } from '../../src/jira/poll.ts'
import { conn, fixture, NOW, raw } from '../wp3/helpers.ts'

const enc = (s: string) => new TextEncoder().encode(s)
const nowS = Math.floor(NOW / 1000)

describe('zoom', () => {
  const zoom = getIntegration('zoom')
  const TOKEN = 'zoom-secret-token-example'
  const sign = (body: string, ts = nowS, secret = TOKEN) => ({
    'x-zm-signature': `v0=${createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`,
    'x-zm-request-timestamp': String(ts),
  })
  const c = { secrets: [TOKEN], extra: {} }
  const body = fixture('zoom/fixtures/recording-completed.json')
  const vreq = (b: string, headers: Record<string, string>) => ({ headers, rawBody: enc(b), url: 'u', now: NOW })

  it('URL validation answers encryptedToken = hex HMAC-SHA256(secret token, plainToken)', () => {
    const plain = 'qgg8vlvZRS6UYooatFL8Aw'
    const r = zoom.handshake?.(
      raw(JSON.stringify({ event: 'endpoint.url_validation', payload: { plainToken: plain } })),
      c,
    )
    expect(r?.status).toBe(200)
    expect(JSON.parse(r?.body ?? '{}')).toEqual({
      plainToken: plain,
      encryptedToken: createHmac('sha256', TOKEN).update(plain).digest('hex'),
    })
  })
  it('validation refuses to sign a caller-chosen "v0:<ts>:<body>" string (no signature oracle) or answer without a secret', () => {
    const forged = `v0:${nowS}:{"event":"recording.completed"}`
    expect(
      zoom.handshake?.(raw(JSON.stringify({ event: 'endpoint.url_validation', payload: { plainToken: forged } })), c)
        ?.status,
    ).toBe(400)
    expect(
      zoom.handshake?.(
        raw(JSON.stringify({ event: 'endpoint.url_validation', payload: { plainToken: 'abcdefgh1234' } })),
        { secrets: [], extra: {} },
      )?.status,
    ).toBe(400)
    expect(zoom.handshake?.(raw('{"event":"recording.completed"}'), c)).toBeNull()
  })
  it('verifies x-zm-signature; rejects tampered, wrong secret, stale, missing', async () => {
    expect(await zoom.verify(vreq(body, sign(body)), c)).toEqual({
      ok: true,
      deliveryKey: 'zoom:recording.completed:abcdefghijklmnopqrstuv==',
    })
    expect((await zoom.verify(vreq(`${body} `, sign(body)), c)).ok).toBe(false)
    expect((await zoom.verify(vreq(body, sign(body, nowS, 'wrong')), c)).ok).toBe(false)
    expect(await zoom.verify(vreq(body, sign(body, nowS - 400)), c)).toEqual({ ok: false, reason: 'stale_timestamp' })
    expect(await zoom.verify(vreq(body, {}), c)).toEqual({ ok: false, reason: 'missing_header' })
    expect((await zoom.verify(vreq(body, sign(body, nowS, 'old')), { secrets: [TOKEN, 'old'], extra: {} })).ok).toBe(
      true,
    )
  })
  it('normalizes recording.completed and keeps no download token or file url', async () => {
    const ev = await zoom.normalize(raw(body), conn({ integration: 'zoom', work: true, thread: 'work' }))
    expect(ev).toHaveLength(1)
    expect(ev[0]).toMatchObject({
      kind: 'zoom.recording_ready',
      title: 'Recording ready: Weekly sync',
      url: 'https://example.com/rec/share/abc',
    })
    expect(JSON.stringify(ev)).not.toMatch(/SHOULD_NEVER_APPEAR|download/)
    expect(NormalizedEvent.safeParse(ev[0]).success).toBe(true)
    expect(await zoom.normalize(raw('{"event":"meeting.started"}'), conn())).toEqual([])
  })

  it('validation with signature headers requires them to be valid', () => {
    const b = JSON.stringify({ event: 'endpoint.url_validation', payload: { plainToken: 'abcdefgh1234' } })
    expect(zoom.handshake?.(raw(b, sign(b)), c)?.status).toBe(200)
    expect(zoom.handshake?.(raw(b, sign(b, nowS, 'wrong')), c)?.status).toBe(400)
  })
})

describe('salesforce', () => {
  const sf = getIntegration('salesforce')
  const xml = fixture('salesforce/fixtures/outbound.xml')
  const c = { secrets: [], extra: { org_id: '00D000000000062' } }
  const vr = (b: string) => ({ headers: {}, rawBody: enc(b), url: 'u', now: NOW })
  it('accepts the configured org (15 or 18 char) and returns the notification id as the delivery key', async () => {
    expect(await sf.verify(vr(xml), c)).toEqual({ ok: true, deliveryKey: 'sf:04l000000000001AAA' })
    expect((await sf.verify(vr(xml), { secrets: [], extra: { org_id: '00D000000000062EAA' } })).ok).toBe(true)
  })
  it('rejects another org, no configured org, junk, and any DOCTYPE/ENTITY (XXE)', async () => {
    expect(await sf.verify(vr(xml), { secrets: [], extra: { org_id: '00D000000000099' } })).toEqual({
      ok: false,
      reason: 'org_mismatch',
    })
    expect(await sf.verify(vr(xml), { secrets: [], extra: {} })).toEqual({ ok: false, reason: 'org_id_not_configured' })
    expect(await sf.verify(vr('<html/>'), c)).toEqual({ ok: false, reason: 'bad_soap' })
    expect(
      await sf.verify(vr(xml.replace('<soapenv:Envelope', '<!DOCTYPE x [<!ENTITY a "b">]><soapenv:Envelope')), c),
    ).toEqual({ ok: false, reason: 'bad_soap' })
  })
})

describe('jira verify (Automation Bearer and admin webhook)', () => {
  const jira = getIntegration('jira')
  const c = { secrets: ['jira-secret-1234567890'], extra: {} }
  const post = (headers: Record<string, string>, body = '{"key":"PROJ-1"}') => ({
    headers,
    rawBody: enc(body),
    url: 'u',
    now: NOW,
  })
  it('accepts the Bearer secret and the admin-webhook HMAC; rejects wrong, missing and tampered', async () => {
    expect((await jira.verify(post({ authorization: 'Bearer jira-secret-1234567890' }), c)).ok).toBe(true)
    expect((await jira.verify(post({ authorization: 'Bearer nope' }), c)).ok).toBe(false)
    expect((await jira.verify(post({ authorization: 'Basic abc' }), c)).ok).toBe(false)
    expect(await jira.verify(post({}), c)).toEqual({ ok: false, reason: 'missing_header' })
    const body = '{"webhookEvent":"jira:issue_updated"}'
    const hub = `sha256=${createHmac('sha256', c.secrets[0] as string)
      .update(body)
      .digest('hex')}`
    expect(
      await jira.verify(post({ 'x-hub-signature': hub, 'x-atlassian-webhook-identifier': 'w1' }, body), c),
    ).toEqual({ ok: true, deliveryKey: 'jira:w1' })
    expect((await jira.verify(post({ 'x-hub-signature': hub }, `${body} `), c)).ok).toBe(false)
  })
})

describe('jira poller (fake fetch)', () => {
  const jira = getIntegration('jira')
  const extra = { site: 'example.atlassian.net', email: 'alex@example.com' }
  const search = fixture('jira/fixtures/search.json')
  type Call = { url: string; init: RequestInit }
  const fakeFetch = (calls: Call[], opts: { status?: number } = {}) =>
    (async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init })
      if (opts.status) return new Response('{}', { status: opts.status })
      if (url.endsWith('/_edge/tenant_info')) return new Response('{"cloudId":"11111111-2222-3333-4444-555555555555"}')
      if (url.endsWith('/rest/api/3/myself')) return new Response('{"accountId":"acct-me"}')
      if (url.endsWith('/rest/api/3/search/jql')) return new Response(search)
      return new Response('{}', { status: 404 })
    }) as unknown as typeof fetch
  const ctx = (cursor: string | null, now: number, f: typeof fetch) => ({
    cursor,
    secrets: { token: 'tok-SECRET' },
    extra,
    now,
    fetch: f,
  })
  it('401 throws without echoing the token; a hostile site is refused before any request', async () => {
    const calls: Call[] = []
    await expect(jira.poll?.(ctx(null, NOW, fakeFetch(calls, { status: 401 })))).rejects.toThrow('Jira answered 401')
    const bad = { ...ctx(null, NOW, fakeFetch(calls)), extra: { ...extra, site: '169.254.169.254' } }
    const n = calls.length
    await expect(jira.poll?.(bad)).rejects.toThrow('atlassian.net')
    expect(calls.length).toBe(n)
    expect(validSite('evil.example.com')).toBe(false)
    expect(validSite('a.atlassian.net.evil.com')).toBe(false)
    expect(validSite('team-1.atlassian.net')).toBe(true)
  })
  it("normalizes polled issues: assignment, status, comment by others; not the owner's own comment or old comments", async () => {
    const first = await jira.poll?.(ctx(null, NOW - 3600_000, fakeFetch([])))
    const r = await jira.poll?.(ctx(first?.cursor ?? null, NOW, fakeFetch([])))
    const jc = conn({ integration: 'jira', thread: 'work', work: true, extra })
    const events = (await Promise.all((r?.deliveries ?? []).map((d) => jira.normalize(d, jc)))).flat()
    expect(events.map((e) => e.kind).sort()).toEqual(['jira.assigned', 'jira.assigned', 'jira.comment', 'jira.status'])
    const comment = events.find((e) => e.kind === 'jira.comment')
    expect(comment?.summary).toContain('Please check javascript:alert(1)')
    expect(comment?.url).toBe('https://example.atlassian.net/browse/PROJ-12')
    expect(events.every((e) => e.work && e.thread === 'work')).toBe(true)
    for (const e of events) expect(NormalizedEvent.safeParse(e).success).toBe(true)
    // Re-running over the overlap gives the same dedup keys.
    const again = (await Promise.all((r?.deliveries ?? []).map((d) => jira.normalize(d, jc)))).flat()
    expect(again.map((e) => e.dedup_key)).toEqual(events.map((e) => e.dedup_key))
  })
})
