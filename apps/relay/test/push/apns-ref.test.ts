// WP-I5 re-review R3/R4/R6: the opaque thread reference, and a test button that tells the truth about the phone.
import {
  createDeviceKey,
  createPhoneKeys,
  FOLLOW_SEAL_KIND,
  type FollowContentStateT,
  openPush,
  signNativeGrant,
} from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { FollowEngine } from '../../src/core/follow.ts'
import { listFollowDevices, putFollowTokens } from '../../src/core/follow-store.ts'
import { createApnsSender } from '../../src/core/push-apns.ts'
import { ORIGIN, startTestRelay, type TestRelay } from '../core/harness.ts'
import { type FakeApns, startFakeApns, testKey } from '../helpers/fake-apns.ts'

vi.setConfig({ testTimeout: 30_000 })
const key = testKey()
const ENV = {
  APNS_KEY_ID: 'KEYID12345',
  APNS_TEAM_ID: 'TEAMID1234',
  APNS_KEY_P8: key.p8,
  APNS_BUNDLE_ID: 'com.example.talos',
}
const TOKEN = 'a'.repeat(64)
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})
const h = (dev: string) => ({
  'X-Test-Session': dev,
  Origin: ORIGIN,
  'X-Talos-CSRF': '1',
  'content-type': 'application/json',
})

async function world() {
  const fake: FakeApns = await startFakeApns(key.publicKey)
  cleanups.push(() => fake.close())
  const r: TestRelay = await startTestRelay({
    clock: fakeClock(new Date().toISOString()),
    env: ENV,
    apnsAuthority: () => fake.url,
  })
  cleanups.push(() => r.stop())
  const dev = await createDeviceKey()
  r.relay.services.db
    .prepare(
      'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
    )
    .run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', Date.now())
  r.runtime.store.putPushDevice({ deviceId: dev.deviceId, token: TOKEN, env: 'sandbox' })
  return { r, fake, dev }
}
const get = (r: TestRelay, path: string, dev?: string) =>
  fetch(`${r.httpBase}${path}`, { headers: dev ? h(dev) : { Origin: ORIGIN } })

describe('opaque thread reference', () => {
  it('is stable per thread, random, and carries nothing of the id', async () => {
    const { r } = await world()
    const a = r.runtime.store.pushRef('severance_talks_with_bob')
    expect(r.runtime.store.pushRef('severance_talks_with_bob')).toBe(a)
    expect(r.runtime.store.pushRef('another')).not.toBe(a)
    expect(a).toMatch(/^r_[A-Za-z0-9_-]{16}$/)
    expect(a).not.toMatch(/severance/)
  })

  it('a push for a named thread opens through the reference, and only a signed-in session can resolve it', async () => {
    const { r, fake, dev } = await world()
    await r.runtime.push.notify({ template: 'reply', thread_id: 'severance_talks_with_bob' }, { force: true })
    const talos = fake.requests[0]?.body.talos as { navigate: string }
    const ref = talos.navigate.replace('/open/', '')
    expect(fake.requests[0]?.rawBody).not.toMatch(/severance/)
    expect(fake.requests[0]?.body.aps).toMatchObject({ 'thread-id': `thread:${ref}` })
    expect(fake.requests[0]?.collapseId).toMatch(/^[0-9a-f]{32}$/)
    const ok = await get(r, `/api/push/ref/${ref}`, dev.deviceId)
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ thread_id: 'severance_talks_with_bob' })
    expect((await get(r, `/api/push/ref/${ref}`)).status).toBe(401)
    expect((await get(r, '/api/push/ref/r_AAAAAAAAAAAAAAAA', dev.deviceId)).status).toBe(404)
    expect((await get(r, '/api/push/ref/severance_talks_with_bob', dev.deviceId)).status).toBe(400)
    expect((await get(r, '/api/push/ref/r_short', dev.deviceId)).status).toBe(400)
  })
})

it('two replies in one thread are one alert for a phone that was offline; another thread has its own', async () => {
  const { r, fake } = await world()
  for (const thread_id of ['trip', 'trip', 'garden', 'general'])
    await r.runtime.push.notify({ template: 'reply', thread_id }, { force: true })
  const [a, b, c, d] = fake.requests.map((q) => q.collapseId)
  expect(a).toMatch(/^[0-9a-f]{32}$/) // hashed with the relay, so two Macs never share one
  expect(b).toBe(a)
  expect(new Set([a, c, d]).size).toBe(3)
})

describe('the iPhone test button (R6)', () => {
  const test = (r: TestRelay, dev: string) =>
    fetch(`${r.httpBase}/api/push/test?via=apns`, { method: 'POST', headers: h(dev), body: '{}' })

  it('is NOT sent when Apple refused, even though a browser subscription took the push', async () => {
    const { r, fake, dev } = await world()
    r.runtime.store.putSub({ endpoint: 'https://fcm.googleapis.com/send/abc', keys: { p256dh: 'a', auth: 'b' } })
    fake.replyAll({ status: 403, reason: 'InvalidProviderToken' })
    expect((await test(r, dev.deviceId)).status).toBe(502)
    // the plain route (the browser's own button) still reads the browser's result
    const plain = await fetch(`${r.httpBase}/api/push/test`, { method: 'POST', headers: h(dev.deviceId), body: '{}' })
    expect(plain.status).toBe(204)
  })
})

describe('the Lock Screen box (#1713)', () => {
  it('a thread the owner named reaches Apple only inside a seal that opens on that phone, and with names on Never not at all', async () => {
    const { r, fake, dev } = await world()
    const clock = fakeClock(new Date().toISOString())
    const phone = await createPhoneKeys()
    const grant = await signNativeGrant({
      deviceId: dev.deviceId,
      devicePrivateKey: dev.privateKey,
      encPub: phone.encPub,
      actPub: phone.actPub,
      nowMs: clock.now(),
    })
    r.runtime.store.putNativeGrant({
      deviceId: dev.deviceId,
      encPub: phone.encPub,
      actPub: phone.actPub,
      grantJson: JSON.stringify(grant),
      exp: Date.parse(grant.exp),
    })
    const { db, crypto } = r.relay.services
    putFollowTokens(
      { db, crypto, clock },
      { deviceId: dev.deviceId, env: 'sandbox', startToken: 'c'.repeat(64), mark: 'Zq3_xY-0123456789abcdE' },
    )
    const named = 'Severance talks with Bob'
    // with "Main threads" the box names this one too: that choice is about notifications
    let cfg = {
      ...DEFAULT_AGENT_CONFIG,
      notifications: { ...DEFAULT_AGENT_CONFIG.notifications, show_thread_names: 'fixed_only' as const },
      threads: [
        ...DEFAULT_AGENT_CONFIG.threads,
        { ...DEFAULT_AGENT_CONFIG.threads[0], id: 'severance_talks_with_bob', name: named, kind: 'agent' as const },
      ],
    } as typeof DEFAULT_AGENT_CONFIG
    const apns = createApnsSender({
      config: { keyId: 'KEYID12345', teamId: 'TEAMID1234', keyP8: key.p8, bundleId: 'com.example.talos' },
      clock,
      log: r.relay.services.log,
      authority: () => fake.url,
      collapseKey: 'relay-one',
    })
    const engine = new FollowEngine({
      db,
      crypto,
      clock,
      log: r.relay.services.log,
      store: r.runtime.store,
      apns,
      config: () => cfg,
      atScreen: () => false,
    })
    engine.onState([{ thread_id: 'severance_talks_with_bob', state: 'waits' }])
    await engine.idle()
    const sent = fake.requests.find((q) => q.pushType === 'liveactivity')
    if (!sent) throw new Error('no Live Activity push left')
    expect(sent.topic).toBe('com.example.talos.push-type.liveactivity')
    for (const word of ['everance', 'Bob', 'bob']) expect(sent.rawBody).not.toContain(word)
    const row = (sent.body.aps as { 'content-state': FollowContentStateT })['content-state'].rows[0]
    expect(row?.s).toBe('waits')
    const attrs = (sent.body.aps as { attributes: { mark: string; ticket: string } }).attributes
    expect(attrs.mark).toBe('Zq3_xY-0123456789abcdE')
    expect(attrs.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const opened = await openPush({
      envelope: row?.n,
      encPrivate: phone.enc.privateKey,
      deviceId: dev.deviceId,
      kind: FOLLOW_SEAL_KIND,
    })
    expect(opened?.s).toBe(named)
    putFollowTokens(
      { db, crypto, clock },
      { deviceId: dev.deviceId, env: 'sandbox', activityToken: 'd'.repeat(64), mark: 'Zq3_xY-0123456789abcdE' },
    )
    cfg = { ...cfg, notifications: { ...cfg.notifications, show_thread_names: 'none' } }
    engine.onState([{ thread_id: 'severance_talks_with_bob', state: 'waits' }])
    await engine.idle()
    const last = fake.requests.filter((q) => q.pushType === 'liveactivity').at(-1)
    const bare = (last?.body.aps as { event: string; 'content-state': FollowContentStateT }) ?? {}
    expect(bare.event).toBe('update')
    expect(bare['content-state'].rows).toEqual([{ r: row?.r, s: 'waits' }])
    apns?.close()
  })

  async function rig(box = true) {
    const { r, fake, dev } = await world()
    const clock = fakeClock(new Date().toISOString())
    const { db, crypto } = r.relay.services
    const ctx = { db, crypto, clock }
    putFollowTokens(ctx, {
      deviceId: dev.deviceId,
      env: 'sandbox',
      startToken: 'c'.repeat(64),
      mark: 'Zq3_xY-0123456789abcdE',
    })
    if (box)
      putFollowTokens(ctx, {
        deviceId: dev.deviceId,
        env: 'sandbox',
        activityToken: 'd'.repeat(64),
        mark: 'Zq3_xY-0123456789abcdE',
      })
    const apns = createApnsSender({
      config: { keyId: 'KEYID12345', teamId: 'TEAMID1234', keyP8: key.p8, bundleId: 'com.example.talos' },
      clock,
      log: r.relay.services.log,
      authority: () => fake.url,
      collapseKey: 'relay-one',
    })
    const engine = new FollowEngine({
      db,
      crypto,
      clock,
      log: r.relay.services.log,
      store: r.runtime.store,
      apns,
      config: () => DEFAULT_AGENT_CONFIG,
      atScreen: () => false,
    })
    cleanups.push(() => apns?.close())
    const events = () =>
      fake.requests.filter((q) => q.pushType === 'liveactivity').map((q) => (q.body.aps as { event: string }).event)
    return { r, fake, dev, ctx, engine, events, clock }
  }

  it('a box the owner swiped away does not start again for the same rows, and an old box ending does not end the new one', async () => {
    const { dev, ctx, engine, events } = await rig()
    const base = { deviceId: dev.deviceId, env: 'sandbox' as const, mark: 'Zq3_xY-0123456789abcdE' }
    engine.onState([{ thread_id: 'general', state: 'waits' }])
    await engine.idle()
    expect(events()).toEqual(['update']) // a box is showing (its token is held): the rows are updated, not started
    // an older box's end note names a token that is not the held one: nothing is cleared
    putFollowTokens(ctx, { ...base, endedToken: 'e'.repeat(64) })
    expect(listFollowDevices(ctx)[0]?.activityToken).toBe('d'.repeat(64))
    // the owner swipes the shown box away: its own token ends it
    putFollowTokens(ctx, { ...base, endedToken: 'd'.repeat(64) })
    expect(listFollowDevices(ctx)[0]?.activityToken).toBeNull()
    engine.kick()
    await engine.idle()
    expect(events()).toEqual(['update']) // the same waiting thread does not bring it back
    // a swipe silences only what is still true: answered, then waiting again an hour later, it is new and starts a box
    engine.onState([])
    await engine.idle()
    engine.onState([{ thread_id: 'general', state: 'waits' }])
    await engine.idle()
    expect(events()).toEqual(['update', 'start'])
  })

  it("Main's chat status reset when the Mac drops off is not Done: the row says No news", async () => {
    const { r, engine, events, fake } = await rig()
    const since = new Date().toISOString()
    r.runtime.store.setStatus({ thread_id: 'general', state: 'working', since })
    engine.kick()
    await engine.idle()
    engine.macGone() // the Mac drops off; the relay then sets the chat status to idle, which is no end
    r.runtime.store.setStatus({ thread_id: 'general', state: 'idle', since })
    engine.kick()
    await engine.idle()
    const last = fake.requests.filter((q) => q.pushType === 'liveactivity').at(-1)
    if (!last) throw new Error('no Live Activity push left')
    const rows = (last.body.aps as { 'content-state': FollowContentStateT })['content-state'].rows
    expect(events().at(-1)).toBe('update')
    expect(rows.map((x) => x.s)).toEqual(['nonews'])
  })

  it('a start whose box never reports its token is not started again for the same wait, only for something new', async () => {
    const { engine, events, clock } = await rig(false)
    engine.onState([{ thread_id: 'general', state: 'waits' }])
    await engine.idle()
    clock.set(clock.now() + 11 * 60_000)
    engine.onState([{ thread_id: 'general', state: 'waits' }])
    await engine.idle()
    expect(events()).toEqual(['start'])
    clock.set(clock.now() + 11 * 60_000)
    engine.onState([
      { thread_id: 'general', state: 'waits' },
      { thread_id: 'inbox', state: 'waits' },
    ])
    await engine.idle()
    expect(events()).toEqual(['start', 'start'])
  })

  it('a box Apple calls gone (410) before its ended note arrives keeps what it showed answered: the same wait does not bring it back', async () => {
    const { engine, events, clock, fake, ctx } = await rig()
    engine.onState([{ thread_id: 'general', state: 'waits' }])
    await engine.idle()
    fake.reply('d'.repeat(64), { status: 410 })
    clock.set(clock.now() + 4 * 60_000)
    engine.onState([{ thread_id: 'general', state: 'waits' }]) // a refresh is due: the update meets the 410
    await engine.idle()
    expect(listFollowDevices(ctx)[0]?.activityToken).toBeNull()
    clock.set(clock.now() + 11 * 60_000)
    engine.onState([{ thread_id: 'general', state: 'waits' }])
    await engine.idle()
    expect(events()).toEqual(['update', 'update'])
  })

  it('a removed phone has its box ended even when Apple is out of reach at first, and its tokens are gone', async () => {
    const { engine, events, clock, fake, dev, r } = await rig()
    r.relay.services.db.prepare('update auth_devices set revoked = 1 where id = ?').run(dev.deviceId)
    fake.reply('d'.repeat(64), { status: 500 })
    await engine.endAndForget(dev.deviceId)
    expect(r.relay.services.db.prepare('select count(*) from core_follow_activity').pluck().get()).toBe(0)
    fake.reply('d'.repeat(64), { status: 200 })
    clock.set(clock.now() + 61_000)
    engine.kick()
    await engine.idle()
    expect(events()).toEqual(['end', 'end'])
    expect(r.relay.services.db.prepare('select count(*) from core_follow_ending').pluck().get()).toBe(0)
    // ...and a box that started before its token came: the phone is removed, then the late token posted with the start's ticket is taken, only to end it
    const x = await rig(false)
    x.engine.onState([{ thread_id: 'general', state: 'waits' }])
    await x.engine.idle()
    const start = x.fake.requests.find((q) => q.pushType === 'liveactivity')
    if (!start) throw new Error('no start left')
    const ticket = (start.body.aps as { attributes: { ticket: string } }).attributes.ticket
    x.r.relay.services.db.prepare('update auth_devices set revoked = 1 where id = ?').run(x.dev.deviceId)
    await x.engine.endAndForget(x.dev.deviceId)
    const post = (body: Record<string, unknown>) =>
      fetch(`${x.r.httpBase}/api/push/activity/box`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: ORIGIN },
        body: JSON.stringify({ v: 1, mark: 'Zq3_xY-0123456789abcdE', ticket, env: 'sandbox', ...body }),
      }).then((res) => res.status)
    expect(await post({ activity_token: 'e'.repeat(64) })).toBe(204)
    await x.r.runtime.follow.idle() // the relay's own engine took the post's kick and sent the end
    expect(x.events()).toEqual(['start', 'end'])
    expect(await post({ activity_token: 'f'.repeat(64) })).toBe(401) // the ticket is spent
  })

  describe('the box token without a page (POST /api/push/activity/box)', () => {
    const MARK = 'Zq3_xY-0123456789abcdE'
    const tok = (n: number) => String(n).repeat(64).slice(0, 64)
    async function started() {
      const x = await rig(false)
      x.engine.onState([{ thread_id: 'general', state: 'waits' }])
      await x.engine.idle()
      const start = x.fake.requests.find((q) => q.pushType === 'liveactivity')
      if (!start) throw new Error('no start left')
      const attrs = (start.body.aps as { attributes: { mark: string; ticket: string } }).attributes
      const post = (body: Record<string, unknown>) =>
        fetch(`${x.r.httpBase}/api/push/activity/box`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Origin: ORIGIN },
          body: JSON.stringify({ v: 1, mark: MARK, ticket: attrs.ticket, env: 'sandbox', ...body }),
        }).then((res) => res.status)
      const held = () =>
        listFollowDevices({ db: x.r.relay.services.db, crypto: x.r.relay.services.crypto, clock: x.clock })[0]
      return { ...x, attrs, post, held }
    }

    it('refuses a wrong ticket, a wrong mark, a sixth change and anything after the end; clearing works after the limit', async () => {
      const { attrs, post, held } = await started()
      expect(attrs.mark).toBe(MARK)
      expect(await post({ ticket: 'A'.repeat(43), activity_token: tok(1) })).toBe(401)
      expect(await post({ mark: 'B'.repeat(22), activity_token: tok(1) })).toBe(401)
      expect(held()?.activityToken).toBeNull()
      for (const n of [1, 2, 3, 4, 5]) {
        const st = await post({ activity_token: tok(n) })
        expect(st).toBe(204)
      }
      expect(await post({ activity_token: tok(6) })).toBe(401) // the sixth change
      expect(held()?.activityToken).toBe(tok(5))
      expect(await post({ ended_token: tok(5) })).toBe(204) // ending still works after the limit
      expect(held()?.activityToken).toBeNull()
      expect(await post({ activity_token: tok(7) })).toBe(401) // the ticket died with the box
    })

    it('refuses after sign-out, for a removed phone and after the end', async () => {
      const a = await started()
      await a.engine.endAndForget(a.dev.deviceId)
      expect(await a.post({ activity_token: tok(1) })).toBe(204) // taken only to end that box (the ending list), never kept for a phone
      expect(a.held()).toBeUndefined()
      const b = await started()
      b.r.relay.services.db.prepare('update auth_devices set revoked = 1 where id = ?').run(b.dev.deviceId)
      expect(await b.post({ activity_token: tok(1) })).toBe(401)
      const c = await started() // and after the box ended, well inside the limit
      expect(await c.post({ activity_token: tok(1) })).toBe(204)
      expect(await c.post({ ended_token: tok(1) })).toBe(204)
      expect(await c.post({ activity_token: tok(2) })).toBe(401)
    })
  })
})
