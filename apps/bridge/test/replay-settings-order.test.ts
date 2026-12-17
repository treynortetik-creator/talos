// A replay after `ready` is handled in the relay's order, settings and device frames included (#1643): a config.patch or
// device.revoked that follows a message never runs ahead of it, and a revocation is still applied the moment it arrives.

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, renameSync, rmdirSync } from 'node:fs'
import { mkFrame, t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { Enrollment } from '../src/enrollment.ts'
import { nullLogger } from '../src/log.ts'
import type { Notification } from '../src/notify.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

// a harness start and a second bridge: more than 30 s on a loaded machine
setDefaultTimeout(t(120_000))

let h: Harness | undefined
let b2: Bridge | undefined
afterEach(async () => {
  await b2?.stop()
  b2 = undefined
  await h?.stop()
  h = undefined
})

/** A harness with a second thread, "side", whose bridge is stopped: frames sent now wait in the relay. */
async function asleep(): Promise<Harness> {
  h = await startHarness({
    config: (c) => ({
      ...c,
      threads: [
        ...c.threads,
        {
          ...(c.threads[0] as object),
          id: 'side',
          name: 'Side',
          kind: 'fixed',
          order: 2,
        } as (typeof c.threads)[number],
      ],
    }),
  })
  await h.bridge.stop()
  return h
}

/**
 * The owner deletes "side". Only an archived thread can be deleted (#1816), and no shipped app ever sent a patch that drops a
 * live one, so "side" is archived first: written to the stopped bridge's config, as an earlier archive would have left it.
 */
async function removeSide(x: Harness) {
  const path = `${x.home}/config.json`
  const cfg = JSON.parse(await Bun.file(path).text())
  for (const th of cfg.threads) if (th.id === 'side') th.archived = true
  await Bun.write(path, JSON.stringify(cfg, null, 2))
  return x.app.sign({
    ...mkFrame('config.patch'),
    base_rev: cfg.rev,
    patch: { threads: cfg.threads.filter((th: { id: string }) => th.id !== 'side') },
  })
}

/** Queues `frames` in the relay in this order, then brings a new bridge up on them. */
async function replay(
  x: Harness,
  frames: object[],
  opts: { ageMs?: number; settleMs?: number; mutate?: (b: Bridge) => void } = {},
) {
  const received_at = new Date(Date.now() - (opts.ageMs ?? 0)).toISOString()
  for (const [i, f] of frames.entries()) x.relay.sendToBridge({ ...f, relay: { seq: i + 1, received_at } } as never)
  const env = loadEnv({ TALOS_APP_HOME: x.home, TALOS_APP_RELAY_URL: x.relay.httpUrl, TALOS_APP_BRIDGE: '1' })
  const settleMs = opts.settleMs ?? 100
  const b = await Bridge.create({ env, logger: nullLogger, inbound: { settleMs, maxSettleMs: settleMs * 3 } })
  const told: Notification[] = []
  b.setEmit(async (n) => {
    told.push(n)
  })
  opts.mutate?.(b)
  b2 = b
  b.start()
  await waitFor(() => b.client?.connected === true, 10_000, 'connect')
  return { b, told }
}

async function drained(x: Harness, b: Bridge) {
  await waitFor(() => x.relay.buffered().length === 0, 10_000, 'drain')
  await b.inbound?.idle()
}

const indexOfText = (told: Notification[], s: string) => told.findIndex((n) => n.content.includes(s))

describe('replay keeps the relay order for settings and device frames', () => {
  test('a message sent before a config.patch is handled before the patch', async () => {
    const x = await asleep()
    const msg = await x.app.buildMessage('side', 'summarise Side before I delete it')
    const { b, told } = await replay(x, [msg, await removeSide(x)])
    await drained(x, b)
    const at = told.findIndex((n) => n.meta.message_id === msg.client_msg_id)
    expect(at).toBeGreaterThanOrEqual(0)
    expect(indexOfText(told, 'side removed')).toBeGreaterThan(at)
  })

  test('a config.patch between two old messages ends the backlog run: it is applied between them', async () => {
    const x = await asleep()
    const one = await x.app.buildMessage('side', 'first old message')
    const patch = await removeSide(x)
    const two = await x.app.buildMessage('general', 'second old message')
    const { b, told } = await replay(x, [one, patch, two], { ageMs: 20 * 60_000 })
    await drained(x, b)
    const first = indexOfText(told, 'first old message')
    const removed = indexOfText(told, 'side removed')
    expect(first).toBeGreaterThanOrEqual(0)
    expect(removed).toBeGreaterThan(first)
    expect(indexOfText(told, 'second old message')).toBeGreaterThan(removed)
  })

  test('a revocation held behind a message is applied the moment it arrives, not when the batch runs', async () => {
    const x = await asleep()
    const victim = 'd_rjxnk4xufxem5xago5zd'
    const msg = await x.app.buildMessage('general', 'held in the settle window')
    const { b, told } = await replay(x, [msg, { ...mkFrame('device.revoked'), device_id: victim }], {
      settleMs: 4000,
    })
    await waitFor(() => b.ctx.devices.isRevoked(victim), 3000, 'the early revoke')
    expect(told).toHaveLength(0) // the message and the notice still wait, in that order
    await drained(x, b)
    const at = indexOfText(told, 'held in the settle window')
    expect(at).toBeGreaterThanOrEqual(0)
    expect(indexOfText(told, `Device revoked: ${victim}`)).toBeGreaterThan(at)
  })

  test('a revoke that could not be written on arrival is retried at once, not held behind the message', async () => {
    const x = await asleep()
    const victim = 'd_rjxnk4xufxem5xago5zd'
    const msg = await x.app.buildMessage('general', 'held in the settle window')
    const { b, told } = await replay(x, [msg, { ...mkFrame('device.revoked'), device_id: victim }], {
      settleMs: 8000,
      mutate: (br) => {
        const real = br.ctx.devices.revoke.bind(br.ctx.devices)
        let failed = false
        br.ctx.devices.revoke = (id, at) => {
          if (!failed) {
            failed = true
            throw new Error('disk busy')
          }
          real(id, at)
        }
      },
    })
    // signed reads skip the hold, so until this is written they are answered for the revoked device
    await waitFor(() => b.ctx.devices.isRevoked(victim), 5000, 'the retried revoke')
    expect(indexOfText(told, 'held in the settle window')).toBe(-1)
    await drained(x, b)
    expect(indexOfText(told, 'held in the settle window')).toBeGreaterThanOrEqual(0)
  })

  test('a message after its device was revoked is refused even when the revoke cannot be written', async () => {
    const x = await asleep()
    const before = await x.app.buildMessage('general', 'sent before the revoke')
    const after = await x.app.buildMessage('general', 'sent after the revoke')
    const revoked = { ...mkFrame('device.revoked'), device_id: x.app.device.deviceId }
    const { b, told } = await replay(x, [before, revoked, after], {
      mutate: (br) => {
        br.ctx.devices.revoke = () => {
          throw new Error('disk full')
        }
      },
    })
    // the unwritten revoke stays unacked, for the next replay; both messages are settled
    await waitFor(() => x.relay.buffered().length === 1, 10_000, 'the messages settled')
    await b.inbound?.idle()
    expect(indexOfText(told, 'sent before the revoke')).toBeGreaterThanOrEqual(0)
    expect(indexOfText(told, 'sent after the revoke')).toBe(-1)
  })

  // The revoke cannot be written (a full disk): devices.json still pins the device, so every owner frame it signs after the
  // revoke is refused, whatever its type and however late it comes.
  const diskFull = (br: Bridge) => {
    br.ctx.devices.revoke = () => {
      throw new Error('disk full')
    }
  }

  test('a card.resolve signed after an unwritable revoke of its device is refused', async () => {
    h = await startHarness()
    const x = h
    const made = await x.bridge.callTool('card', {
      thread_id: 'general',
      kind: 'message',
      title: 'Send the update',
      primary_label: 'Send',
      kill_label: 'Kill draft',
      risk: 'low',
      origin: 'chat',
      destination: [{ label: 'To', value: 'someone@example.com' }],
      body: 'Draft body',
      fields: [{ key: 'subject', label: 'Subject', value: 'Update', editable: true }],
    })
    const id = /card (c_[0-9A-HJKMNP-TV-Z]{26})/.exec(made.content[0]?.text ?? '')?.[1] as string
    const card = (await x.relay.expectFrame('card.create', (f) => f.card.id === id, { direction: 'from_bridge' })).card
    await x.bridge.stop()
    const revoked = { ...mkFrame('device.revoked'), device_id: x.app.device.deviceId }
    const tap = await x.app.sign({
      ...mkFrame('card.resolve'),
      card_id: card.id,
      action: 'primary',
      payload_hash: card.payload_hash,
    })
    const { b, told } = await replay(x, [revoked, tap], { mutate: diskFull })
    await waitFor(() => x.relay.buffered().length === 1, 10_000, 'the tap settled')
    await b.inbound?.idle()
    expect(b.ctx.ledger.get(card.id)?.state).toBe('pending')
    expect(told.some((n) => n.meta.card_action !== undefined)).toBe(false)
  })

  test('a config.patch signed after an unwritable revoke of its device changes nothing', async () => {
    const x = await asleep()
    const revoked = { ...mkFrame('device.revoked'), device_id: x.app.device.deviceId }
    const { b } = await replay(x, [revoked, await removeSide(x)], { mutate: diskFull })
    await waitFor(() => x.relay.buffered().length === 1, 10_000, 'the patch settled')
    await b.inbound?.idle()
    const cfg = JSON.parse(await Bun.file(`${x.home}/config.json`).text())
    expect(cfg.threads.some((th: { id: string }) => th.id === 'side')).toBe(true)
  })

  test('a live message after the settle window from a device whose revoke is unwritten is refused', async () => {
    const x = await asleep()
    const before = await x.app.buildMessage('general', 'sent before the revoke')
    const revoked = { ...mkFrame('device.revoked'), device_id: x.app.device.deviceId }
    const { b, told } = await replay(x, [before, revoked], { mutate: diskFull })
    await waitFor(() => indexOfText(told, 'sent before the revoke') >= 0, 10_000, 'the replay told')
    const live = await x.app.buildMessage('general', 'sent live after the revoke')
    x.relay.sendToBridge({ ...live, relay: { seq: 9, received_at: new Date().toISOString() } })
    await waitFor(() => indexOfText(told, 'failed its signature check') >= 0, 10_000, 'the live refusal')
    await b.inbound?.idle()
    expect(indexOfText(told, 'sent live after the revoke')).toBe(-1)
  })

  test('the retried revoke ends the device terminal and browser views once it is written', async () => {
    const x = await asleep()
    const victim = 'd_rjxnk4xufxem5xago5zd'
    const ended: string[] = []
    const { b } = await replay(x, [{ ...mkFrame('device.revoked'), device_id: victim }], {
      mutate: (br) => {
        const real = br.ctx.devices.revoke.bind(br.ctx.devices)
        let failed = false
        br.ctx.devices.revoke = (id, at) => {
          if (!failed) {
            failed = true
            throw new Error('disk busy')
          }
          real(id, at)
        }
        Object.assign(br.ctx, {
          term: { endDevice: (id: string) => ended.push(`term:${id}`) },
          browser: { endDevice: (id: string) => ended.push(`browser:${id}`) },
        })
      },
    })
    await drained(x, b)
    Object.assign(b.ctx, { term: undefined, browser: undefined }) // the stubs cannot stop; the real stop must not see them
    expect(b.ctx.devices.isRevoked(victim)).toBe(true)
    expect(ended).toContain(`term:${victim}`)
    expect(ended).toContain(`browser:${victim}`)
  })

  /** A signed term.input from the harness's own device: only its owner check matters here. */
  const termInput = (x: Harness) =>
    x.app.sign({ ...mkFrame('term.input'), term_id: 't_aaaaaaaaaaaaaaaaaaaa', n: 1, bytes_b64: 'bHM=' })
  const ownerCheck = (b: Bridge, raw: Record<string, unknown>) =>
    b.inbound?.verifyOwner({ raw, frame: raw as never, receivedAt: Date.now() })

  test('when neither write works the device views still end and its terminal frames are refused', async () => {
    const x = await asleep()
    const ended: string[] = []
    const revoked = { ...mkFrame('device.revoked'), device_id: x.app.device.deviceId }
    const { b } = await replay(x, [revoked], {
      mutate: (br) => {
        diskFull(br)
        Object.assign(br.ctx, {
          term: { endDevice: (id: string) => ended.push(`term:${id}`) },
          browser: { endDevice: (id: string) => ended.push(`browser:${id}`) },
        })
      },
    })
    await waitFor(() => ended.length >= 2, 10_000, 'the views ended')
    await b.inbound?.idle()
    const raw = (await termInput(x)) as Record<string, unknown>
    const id = x.app.device.deviceId
    const out = [...ended]
    Object.assign(b.ctx, { term: undefined, browser: undefined })
    expect(out).toContain(`term:${id}`)
    expect(out).toContain(`browser:${id}`)
    expect(b.ctx.devices.pinnedKey(id)).toBeUndefined() // what the term and browser deviceOk checks read
    expect((await ownerCheck(b, raw))?.ok).toBe(false)
  })

  test('after a reconnect and before the revoke is replayed, a term.input from that device is refused', async () => {
    const x = await asleep()
    const revoked = { ...mkFrame('device.revoked'), device_id: x.app.device.deviceId }
    const { b } = await replay(x, [revoked], { mutate: diskFull })
    // Wait for the revoke to reach this bridge (marked unsaved on arrival). The relay's buffer is no signal: it holds the
    // revoke from before the bridge started, so a wait on it ends at once and the check below could beat the revoke (#1828).
    await waitFor(() => b.ctx.devices.isRevokeUnsaved(x.app.device.deviceId), 10_000, 'the revoke arrived')
    await b.inbound?.idle()
    b.inbound?.onReady([], 5) // the next connection's ready: the replayed revoke has not come yet
    const raw = (await termInput(x)) as Record<string, unknown>
    expect((await ownerCheck(b, raw))?.ok).toBe(false)
  })

  /** The device's revoke failed to write, then the connection came back: the relay has not replayed the revoke yet. */
  async function afterReconnect(x: Harness) {
    const revoked = { ...mkFrame('device.revoked'), device_id: x.app.device.deviceId }
    const first = await x.app.buildMessage('general', 'sent before the revoke')
    const { b, told } = await replay(x, [first, revoked], { mutate: diskFull })
    await waitFor(() => indexOfText(told, 'sent before the revoke') >= 0, 10_000, 'the first replay told')
    await b.inbound?.idle()
    b.inbound?.onReady([], 5)
    return { b, told }
  }
  const live = (x: Harness, f: object, seq: number) =>
    x.relay.sendToBridge({ ...f, relay: { seq, received_at: new Date().toISOString() } } as never)

  test('after a reconnect a live message from the device with an unsaved revoke is refused', async () => {
    const x = await asleep()
    const { b, told } = await afterReconnect(x)
    live(x, await x.app.buildMessage('general', 'sent after the reconnect'), 20)
    await waitFor(() => indexOfText(told, 'failed its signature check') >= 0, 10_000, 'the refusal')
    await b.inbound?.idle()
    expect(indexOfText(told, 'sent after the reconnect')).toBe(-1)
  })

  test('after a reconnect a config.patch from the device with an unsaved revoke changes nothing', async () => {
    const x = await asleep()
    const { b } = await afterReconnect(x)
    live(x, await removeSide(x), 20)
    await waitFor(() => x.relay.buffered().length === 1, 10_000, 'the patch settled')
    await b.inbound?.idle()
    const cfg = JSON.parse(await Bun.file(`${x.home}/config.json`).text())
    expect(cfg.threads.some((th: { id: string }) => th.id === 'side')).toBe(true)
  })

  test('after a reconnect a card.resolve from the device with an unsaved revoke resolves nothing', async () => {
    h = await startHarness()
    const x = h
    const made = await x.bridge.callTool('card', {
      thread_id: 'general',
      kind: 'message',
      title: 'Send the update',
      primary_label: 'Send',
      kill_label: 'Kill draft',
      risk: 'low',
      origin: 'chat',
      destination: [{ label: 'To', value: 'someone@example.com' }],
      body: 'Draft body',
      fields: [{ key: 'subject', label: 'Subject', value: 'Update', editable: true }],
    })
    const id = /card (c_[0-9A-HJKMNP-TV-Z]{26})/.exec(made.content[0]?.text ?? '')?.[1] as string
    const card = (await x.relay.expectFrame('card.create', (f) => f.card.id === id, { direction: 'from_bridge' })).card
    await x.bridge.stop()
    const { b, told } = await afterReconnect(x)
    live(
      x,
      await x.app.sign({
        ...mkFrame('card.resolve'),
        card_id: card.id,
        action: 'primary',
        payload_hash: card.payload_hash,
      }),
      20,
    )
    await waitFor(() => indexOfText(told, 'failed its signature check') >= 0, 10_000, 'the refusal')
    await b.inbound?.idle()
    expect(b.ctx.ledger.get(card.id)?.state).toBe('pending')
  })

  test('a revoke whose real write fails keeps the device refused, and a later write clears it', async () => {
    const x = await asleep()
    const id = x.app.device.deviceId
    const { b } = await replay(x, [])
    const file = `${x.home}/devices.json`
    renameSync(file, `${file}.keep`)
    mkdirSync(file) // a directory where the file belongs: the store cannot read or write it
    const enroll = new Enrollment(b.ctx)
    const frame = { ...mkFrame('device.revoked'), device_id: id } as never
    await expect(enroll.onRevoked(frame)).rejects.toThrow()
    expect(b.ctx.devices.pinnedKey(id)).toBeUndefined()
    expect(b.ctx.devices.isRevokeUnsaved(id)).toBe(true)
    rmdirSync(file)
    renameSync(`${file}.keep`, file)
    await enroll.onRevoked(frame)
    expect(b.ctx.devices.isRevoked(id)).toBe(true)
    expect(b.ctx.devices.isRevokeUnsaved(id)).toBe(false)
  })

  test('a notice that could not be posted does not count as told: the next failed retry tries again', async () => {
    const x = await asleep()
    const victim = 'd_rjxnk4xufxem5xago5zd'
    const { b } = await replay(x, [], { mutate: diskFull })
    const real = b.ctx.store.addMessage.bind(b.ctx.store)
    let threw = false
    const posted: string[] = []
    b.ctx.store.addMessage = (m) => {
      if (!threw) {
        threw = true
        throw new Error('disk full')
      }
      posted.push(m.text ?? '')
      real(m)
    }
    const enroll = new Enrollment(b.ctx)
    const frame = { ...mkFrame('device.revoked'), device_id: victim } as never
    await expect(enroll.onRevoked(frame)).rejects.toThrow('disk full')
    await expect(enroll.onRevoked(frame)).rejects.toThrow('disk full')
    await expect(enroll.onRevoked(frame)).rejects.toThrow('disk full')
    expect(posted.filter((p) => p.includes(victim))).toHaveLength(1)
  })

  test('a revoke that cannot be saved even on the retry is told to the owner once', async () => {
    const x = await asleep()
    const victim = 'd_rjxnk4xufxem5xago5zd'
    const { b, told } = await replay(x, [{ ...mkFrame('device.revoked'), device_id: victim }], { mutate: diskFull })
    await waitFor(() => indexOfText(told, 'could not be saved on this computer') >= 0, 10_000, 'the notice')
    await b.inbound?.idle()
    expect(told.filter((n) => n.content.includes('could not be saved on this computer'))).toHaveLength(1)
    expect(told.find((n) => n.content.includes('could not be saved'))?.content).toContain(victim)
  })
})
