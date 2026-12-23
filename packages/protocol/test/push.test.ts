import { describe, expect, it } from 'vitest'
import { ApnsRegistration, buildApnsBody, buildPushPayload, type PushConfig, type PushIntent } from '../src/index.ts'

const config: PushConfig = {
  agent: { name: 'Talos' },
  notifications: { show_thread_names: 'fixed_only' },
  threads: [
    { id: 'general', name: 'General', kind: 'fixed' },
    { id: 'inbox', name: 'Inbox', kind: 'system' },
    { id: 'secret_plan', name: 'Q3 layoffs plan', kind: 'agent' },
  ],
}
const CARD = 'c_01JBF3V7Q8K2M4N6P8R0S2T4V6'

describe('buildPushPayload', () => {
  it('hides agent-created thread names under fixed_only, shows them under all, hides everything under none', () => {
    const i: PushIntent = { template: 'reply', thread_id: 'secret_plan' }
    expect(buildPushPayload(i, config).notification.body).toBe('New reply in a thread')
    expect(buildPushPayload(i, { ...config, notifications: { show_thread_names: 'all' } }).notification.body).toBe(
      'New reply in Q3 layoffs plan',
    )
    expect(
      buildPushPayload(
        { template: 'reply', thread_id: 'general' },
        { ...config, notifications: { show_thread_names: 'none' } },
      ).notification.body,
    ).toBe('New reply in a thread')
    expect(buildPushPayload({ template: 'reply', thread_id: 'ghost' }, config).notification.body).toBe(
      'New reply in a thread',
    )
  })

  it('deep links stay in scope', () => {
    expect(buildPushPayload({ template: 'reply', thread_id: 'general' }, config).notification.navigate).toBe(
      '/t/general',
    )
    expect(
      buildPushPayload({ template: 'needs_you', thread_id: 'general', card_id: CARD }, config).notification.navigate,
    ).toBe(`/card/${CARD}`)
    expect(buildPushPayload({ template: 'overnight', count: 1 }, config).notification.navigate).toBe('/t/inbox')
    // a setting the agent changed that affects alerts opens its thread, where the "Changed ... To undo" line is (on the
    // web as in the iPhone app, which opens every thread push in its thread)
    expect(buildPushPayload({ template: 'settings_changed', thread_id: 'general' }, config).notification.navigate).toBe(
      '/t/general',
    )
    // docs/V2-FEATURES.md V1.3: session_stopped opens Settings -> Health like the other health templates
    expect(buildPushPayload({ template: 'session_stopped' }, config).notification.navigate).toBe('/settings/health')
    // the device list in Settings
    expect(buildPushPayload({ template: 'pairing_waiting' }, config).notification.navigate).toBe(
      '/settings/account#devices',
    )
    // junk ids never become a path
    expect(buildPushPayload({ template: 'reply', thread_id: '../../evil' }, config).notification.navigate).toBe('/')
    expect(
      buildPushPayload({ template: 'needs_you', card_id: 'javascript:alert(1)' }, config).notification.navigate,
    ).toBe('/')
  })

  it('property: random text in message/card/sender fields never appears in the output', () => {
    let seed = 0x9e3779b9
    const rnd = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 2 ** 32
    }
    const alphabet =
      'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 <>"\'&;:/\\\u00e9\u4e2d\ud83d\ude00'
    const templates = [
      'reply',
      'needs_you',
      'overnight',
      'session_stopped',
      'device_pinned',
      'bridge_key',
      'storage_full',
    ] as const
    for (let n = 0; n < 500; n++) {
      const text = `zz${Array.from({ length: 12 + Math.floor(rnd() * 40) }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join('')}zz`
      const intent = {
        template: templates[n % templates.length],
        thread_id: n % 2 ? 'general' : undefined,
        // fields a careless caller might try to smuggle in; the type has nowhere for them
        text,
        message_text: text,
        title: text,
        card_title: text,
        sender: text,
        subject: text,
        summary: text,
      } as unknown as PushIntent
      const json = JSON.stringify(buildPushPayload(intent, config))
      expect(json).not.toContain(text)
      expect(json).not.toContain(text.slice(2, 14))
    }
  })
})

describe('buildApnsBody (WP-I5)', () => {
  it('property: random text in message/card/sender/subject fields never reaches the APNs body', () => {
    let seed = 0x1234567
    const rnd = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 2 ** 32
    }
    const alphabet =
      'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 <>"\'&;:/\\\u00e9\u4e2d\ud83d\ude00'
    const templates = [
      'reply',
      'needs_you',
      'overnight',
      'session_stopped',
      'device_pinned',
      'schedule_failed',
      'mac_back',
    ] as const
    for (let n = 0; n < 500; n++) {
      const text = `zz${Array.from({ length: 12 + Math.floor(rnd() * 40) }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join('')}zz`
      const intent = {
        template: templates[n % templates.length],
        thread_id: n % 2 ? 'general' : undefined,
        card_id: n % 3 ? CARD : undefined,
        text,
        message_text: text,
        title: text,
        card_title: text,
        sender: text,
        subject: text,
      } as unknown as PushIntent
      const json = JSON.stringify(buildApnsBody(buildPushPayload(intent, config)))
      expect(json).not.toContain(text)
      expect(json).not.toContain(text.slice(2, 14))
    }
  })

  it('only a card push with a card id gets the Approve category; everything else is Open', () => {
    const cat = (i: PushIntent) => buildApnsBody(buildPushPayload(i, config)).aps.category
    expect(cat({ template: 'needs_you', card_id: CARD })).toBe('TALOS_CARD')
    expect(cat({ template: 'needs_you', thread_id: 'general' })).toBe('TALOS_OPEN')
    expect(cat({ template: 'reply', thread_id: 'general' })).toBe('TALOS_OPEN')
    expect(cat({ template: 'device_pinned' })).toBe('TALOS_OPEN')
  })
})

describe('ApnsRegistration', () => {
  const ok = {
    v: 1,
    type: 'push.apns',
    op: 'register',
    device_id: 'd_abcdefghijklmnopqrst',
    token: 'a'.repeat(64),
    env: 'sandbox',
    ts: '2026-10-31T15:00:00.000Z',
    nonce: 'n'.repeat(20),
    osig: 'x'.repeat(86),
  }
  it('refuses a register without token or env, unknown fields, unknown env and uppercase tokens', () => {
    const { token: _t, ...noToken } = ok
    expect(ApnsRegistration.safeParse(noToken).success).toBe(false)
    expect(ApnsRegistration.safeParse({ ...ok, extra: 1 }).success).toBe(false)
    expect(ApnsRegistration.safeParse({ ...ok, env: 'staging' }).success).toBe(false)
    expect(ApnsRegistration.safeParse({ ...ok, token: 'A'.repeat(64) }).success).toBe(false)
  })
})

describe('session_waiting', () => {
  it('several sessions: one push with the count, opening Home, no thread named', () => {
    const p = buildPushPayload({ template: 'session_waiting', count: 3 }, config)
    expect(p.notification.body).toBe('3 sessions are waiting on you')
    expect(p.notification.navigate).toBe('/')
    // no tag: the next one tells of other sessions, so it must not replace this one at Apple while the phone is offline
    expect(p.notification.tag).toBeUndefined()
  })
})
