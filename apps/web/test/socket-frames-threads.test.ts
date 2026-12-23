// @vitest-environment node
// The threads family (src/lib/socket-frames-threads.ts): thread list, status, presence and read marks still reach the store.
import { mkFrame, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AT, connectedRig, type Rig, STAMP } from './helpers/socket-frames.ts'

let rig: Rig
beforeEach(async () => {
  rig = await connectedRig()
})
afterEach(async () => {
  await rig.stop()
})

const thread = (id: string, order: number) => ({
  id,
  name: id,
  kind: 'agent',
  order,
  notify: 'all',
  archived: false,
  created_at: AT,
})

describe('threads frames', () => {
  it('thread.upsert keeps threads in order, thread.archive flags one, thread.read zeroes its count', async () => {
    rig.relay.sendToApps(mkFrame('thread.upsert', { thread: thread('later', 1002), ...STAMP(1) }))
    rig.relay.sendToApps(mkFrame('thread.upsert', { thread: thread('first', 1001), ...STAMP(2) }))
    await waitFor(() => rig.client.store.getState().threads.some((t) => t.id === 'first'), 2000, 'threads')
    const ids = rig.client.store.getState().threads.map((t) => t.id)
    expect(ids.indexOf('first')).toBeGreaterThanOrEqual(0)
    expect(ids.indexOf('first')).toBeLessThan(ids.indexOf('later'))
    rig.relay.sendToApps(mkFrame('thread.archive', { thread_id: 'later', ...STAMP(3) }))
    await waitFor(
      () => rig.client.store.getState().threads.find((t) => t.id === 'later')?.archived === true,
      2000,
      'archived',
    )
    expect(rig.client.store.getState().lastSeq).toBe(3)
    rig.relay.sendToApps(mkFrame('thread.unread', { thread_id: 'first', count: 3 }))
    await waitFor(() => rig.client.store.getState().unread.first === 3, 2000, 'unread')
    rig.relay.sendToApps(mkFrame('thread.read', { thread_id: 'first', up_to_seq: 3 }))
    await waitFor(() => rig.client.store.getState().unread.first === 0, 2000, 'read')
  })

  it('status and presence replace what the store held', async () => {
    rig.relay.sendToApps(mkFrame('status', { thread_id: 'general', state: 'working', label: 'Reading', since: AT }))
    rig.relay.sendToApps(
      mkFrame('presence', { bridge_online: true, last_seen: AT, queue_depth: 4, features: ['schedules/1'] }),
    )
    await waitFor(() => rig.client.store.getState().presence.queue_depth === 4, 2000, 'presence')
    const s = rig.client.store.getState()
    expect(s.statuses.general).toEqual({ thread_id: 'general', state: 'working', label: 'Reading', since: AT })
    expect(s.presence).toMatchObject({ bridge_online: true, queue_depth: 4, features: ['schedules/1'] })
  })
})

describe('a replayed config.sync', () => {
  const config = () => {
    const c = rig.client.store.getState().config
    if (!c) throw new Error('no config')
    return c
  }
  const ids = () => rig.client.store.getState().threads.map((t) => t.id)
  const sync = (seq: number, rev: number, extra: string[], over: object = {}) => {
    const cfg = {
      ...config(),
      rev,
      threads: [
        ...config().threads.filter((t) => !extra.includes(t.id)),
        ...extra.map((id) => thread(id, 1000) as never),
      ],
    }
    return mkFrame('config.sync', { rev, config: cfg, ...STAMP(seq), ...over })
  }
  const page = (to_seq: number, frames: unknown[], more = false) =>
    rig.relay.sendToApps(mkFrame('catchup.batch', { from_seq: 1, to_seq, frames, more } as never))
  const seq = (n: number) => waitFor(() => rig.client.store.getState().lastSeq === n, 2000, `seq ${n}`)

  it('never replaces the config of `ready`, not even with a higher rev: a restored Mac counts from a lower one', async () => {
    const ready = config()
    const seen = new Set<number | undefined>()
    const off = rig.client.store.subscribe((s) => seen.add(s.config?.rev))
    page(1, [sync(1, ready.rev + 9, ['old'])], true)
    page(2, [sync(2, ready.rev, [])])
    await seq(2)
    off()
    expect([...seen]).toEqual([ready.rev])
    expect(ids()).toEqual(ready.threads.map((t) => t.id))
  })

  it('does not take away a thread a live sync brought, and a live sync with a lower rev still counts', async () => {
    const base = config()
    rig.relay.sendToApps(sync(5, base.rev + 5, ['trip']))
    await waitFor(() => ids().includes('trip'), 2000, 'trip')
    page(3, [mkFrame('config.sync', { rev: base.rev, config: base, ...STAMP(3) })])
    page(6, [])
    await seq(6)
    expect(ids()).toContain('trip')
    expect(config().rev).toBe(base.rev + 5)
    rig.relay.sendToApps(mkFrame('config.sync', { rev: base.rev, config: base, ...STAMP(7) }))
    await seq(7)
    expect(ids()).not.toContain('trip')
    expect(config().rev).toBe(base.rev)
  })

  it('a thread made and removed while away does not come back; one made after the last sync stays', async () => {
    const base = config()
    page(3, [
      mkFrame('thread.upsert', { thread: thread('gone', 1001), ...STAMP(1) }),
      mkFrame('config.sync', { rev: base.rev, config: base, ...STAMP(2) }),
      mkFrame('thread.upsert', { thread: thread('new', 1002), ...STAMP(3) }),
    ])
    await seq(3)
    expect(ids()).not.toContain('gone')
    expect(ids()).toContain('new')
  })
})
