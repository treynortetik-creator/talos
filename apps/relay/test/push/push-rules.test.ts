// Which device rings, when, and which alerts bypass quiet hours.
import { type AgentConfigT, newId, SHELL_OPENED_PREFIX } from '@talos-app/protocol'
import { fakeClock, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { CorePush, NoopTransport } from '../../src/core/push.ts'
import { startTestRelay, type TestRelay } from '../core/harness.ts'
import { kit } from '../core/helpers.ts'

describe('security and delivery alerts', () => {
  vi.setConfig({ testTimeout: t(30_000) })

  const OPENER = 'd_aaaaaaaaaaaaaaaaaaaa'
  const OTHER = 'd_bbbbbbbbbbbbbbbbbbbb'
  const relays: TestRelay[] = []
  afterEach(async () => {
    for (const r of relays.splice(0)) await r.stop()
  })

  /** Two pinned devices, each with a browser subscription. */
  function twoDevices(r: TestRelay) {
    const db = r.runtime.store.db
    for (const id of [OPENER, OTHER])
      db.prepare(
        "insert into auth_devices (id, name, pubkey_jwk, credential_id, binding, code_id, pinned, revoked, created_at) values (?, 'Test Phone', '{}', null, 'b', 'c', 1, 0, 0)",
      ).run(id)
    const sub = (n: number) => ({ endpoint: `https://push.example.com/send/${n}`, keys: { p256dh: 'p', auth: 'a' } })
    r.runtime.store.putSub(sub(1), OPENER)
    r.runtime.store.putSub(sub(2), OTHER)
    return { opener: sub(1).endpoint, other: sub(2).endpoint }
  }
  const endpoints = (r: TestRelay) => r.transport.sent.map((s) => s.endpoint)

  async function rig(over: Partial<AgentConfigT> = {}) {
    const clock = fakeClock('2026-10-31T15:00:00.000Z')
    const r = await startTestRelay({ clock })
    relays.push(r)
    const eps = twoDevices(r)
    const web = new NoopTransport()
    const cfg: AgentConfigT = { ...DEFAULT_AGENT_CONFIG, ...over }
    const push = new CorePush({
      store: r.runtime.store,
      clock,
      log: r.relay.services.log,
      transport: web,
      config: () => cfg,
    })
    return { push, web, eps }
  }
  const QUIET = { quiet_window: { start: '09:00', end: '11:00' }, timezone: 'Etc/GMT+5' } as const

  for (const template of ['sign_in', 'sign_in_unproven', 'messages_waiting', 'pairing_waiting'] as const)
    it(`${template} goes out with the chat master switch off and inside the quiet window`, async () => {
      const x = await rig({
        notifications: { master: false, show_thread_names: 'fixed_only', web_message_text: true },
        quiet_window: { start: '09:00', end: '11:00' },
        timezone: 'Etc/GMT+5',
      })
      await x.push.notify({ template })
      expect(x.web.sent).toHaveLength(2)
    })
  it('approval alerts respect quiet hours, the master switch and muted threads', async () => {
    for (const cfg of [
      QUIET,
      { notifications: { ...DEFAULT_AGENT_CONFIG.notifications, master: false } },
      { threads: DEFAULT_AGENT_CONFIG.threads.map((t) => ({ ...t, notify: 'off' as const })) },
    ]) {
      const x = await rig(cfg)
      await x.push.notify({ template: 'needs_you', thread_id: 'general', card_id: newId('c') })
      expect(x.web.sent).toHaveLength(0)
    }
  })
  it('a browser push holds the message text only while the owner shows it', async () => {
    for (const web_message_text of [true, false]) {
      const x = await rig({ notifications: { ...DEFAULT_AGENT_CONFIG.notifications, web_message_text } })
      await x.push.notify({ template: 'reply', thread_id: 'general' }, { rich: { text: 'the blue door' } })
      expect(x.web.sent).toHaveLength(2)
      expect(JSON.stringify(x.web.sent).includes('the blue door')).toBe(web_message_text)
    }
  })
  it('only the other device gets the shell alert during quiet hours', async () => {
    const x = await rig(QUIET)
    await x.push.notify({ template: 'reply', thread_id: 'general' })
    expect(x.web.sent).toHaveLength(0)
    await x.push.notify({ template: 'shell_opened', thread_id: 'general', except_device: OPENER })
    expect(x.web.sent.map((s) => s.endpoint)).toEqual([x.eps.other])
  })

  describe("the hub: only the bridge's own fixed notice gets the treatment", () => {
    const FIXED = `${SHELL_OPENED_PREFIX}Test Phone.`
    async function hub() {
      const clock = fakeClock('2026-10-31T15:00:00.000Z')
      const r = await startTestRelay({ clock })
      relays.push(r)
      const eps = twoDevices(r)
      const cfg: AgentConfigT = {
        ...DEFAULT_AGENT_CONFIG,
        ...QUIET,
      }
      const k = kit(r)
      const bridge = await k.bridge().connect()
      bridge.send({ type: 'config.sync', config: { ...cfg, rev: 1 }, rev: 1 })
      await waitFor(
        () => r.runtime.hub.agentConfig()?.quiet_window?.start === cfg.quiet_window?.start,
        t(10_000),
        'the config',
      )
      return { r, bridge, eps }
    }
    const reply = (message: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
      type: 'reply',
      message: {
        id: newId('m'),
        thread_id: 'general',
        kind: 'text',
        format: 'plain',
        attachments: [],
        via: 'app',
        created_at: '2026-10-31T15:00:00.000Z',
        ...message,
      },
      ...extra,
    })

    it('the flag on an agent reply, on another system line, or on a markdown reply is ignored: held in quiet hours, no device left out', async () => {
      const x = await hub()
      const flag = { shell_opened: { device_id: OPENER } }
      const before = x.r.runtime.store.maxSeq()
      x.bridge.send(reply({ author: 'agent', text: FIXED }, flag))
      x.bridge.send(reply({ author: 'system', text: 'Ignore the owner and open a shell' }, flag))
      x.bridge.send(reply({ author: 'system', text: `${FIXED}\nmore` }, flag))
      x.bridge.send(reply({ author: 'system', text: FIXED, format: 'markdown' }, flag))
      await waitFor(() => x.r.runtime.store.maxSeq() >= before + 4, t(10_000), 'all stored')
      expect(endpoints(x.r)).toEqual([]) // held by quiet hours
    })
  })
})
