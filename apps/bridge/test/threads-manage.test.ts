// Thread management through the owner-signed config.patch (docs/THREADS.md): the bridge applies a signed patch carrying
// icon/color/topic/order, writes it atomically, syncs it, and tells the agent; an unsigned or forged one changes nothing.
import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { FakeApp } from '@talos-app/testkit'
import { type Harness, startHarness } from './helpers.ts'

let h: Harness
afterEach(async () => h?.stop())

const onDisk = () => JSON.parse(readFileSync(join(h.home, 'config.json'), 'utf8'))
const errFor = async (id: string) =>
  (await h.relay.expectFrame('error', (f) => f.ref === id, { direction: 'from_bridge' })).code

function edited() {
  const cfg = onDisk()
  const [general, inbox] = cfg.threads
  return {
    cfg,
    threads: [
      {
        ...general,
        name: 'Main',
        icon: 'briefcase',
        color: 'pink',
        topic: 'Day to day',
        order: 1,
      },
      { ...inbox, order: 2 },
      {
        id: 'build',
        name: 'App build',
        icon: 'hammer',
        color: 'orange',
        topic: 'Builds, deploys and CI',
        kind: 'fixed',
        order: 0,
        notify: 'all',
        archived: false,
        created_at: '2026-10-30T00:00:00.000Z',
      },
    ],
  }
}

describe('thread management via config.patch', () => {
  test('a signed patch renames, adds, recolours and reorders; ids stay; disk, sync and the agent all agree', async () => {
    h = await startHarness()
    await h.relay.expectFrame('config.sync', () => true, { direction: 'from_bridge' })
    const { cfg, threads } = edited()
    const f = await h.app.sendConfigPatch(cfg.rev, { threads, default_thread: 'build' })
    const sync = await h.relay.expectFrame('config.sync', (s) => s.rev === cfg.rev + 1, { direction: 'from_bridge' })
    await h.relay.expectFrame('ack', (a) => a.ref === f.id, { direction: 'from_bridge' })

    const disk = onDisk()
    expect(disk.rev).toBe(cfg.rev + 1)
    expect(disk.default_thread).toBe('build')
    const general = disk.threads.find((t: { id: string }) => t.id === 'general')
    expect(general).toMatchObject({ name: 'Main', icon: 'briefcase', color: 'pink', topic: 'Day to day', order: 1 })
    expect(disk.threads.find((t: { id: string }) => t.id === 'build')).toMatchObject({ color: 'orange', order: 0 })
    expect(sync.config.threads.map((t) => [t.id, t.color])).toEqual([
      ['general', 'pink'],
      ['inbox', undefined],
      ['build', 'orange'],
    ])

    await h.waitNotes(1)
    const note = h.notes.find((n) => n.content.startsWith('The owner changed threads'))
    expect(note?.meta.kind).toBe('system')
    expect(note?.meta.trust).toBe('system')
    expect(note?.content).toContain('general renamed "General" -> "Main"')
    expect(note?.content).toContain('new thread build "App build", topic "Builds, deploys and CI"')
    expect(note?.content).toContain('general topic is now "Day to day"')
    expect(note?.content).toContain('made build "App build" the default thread')

    const list = await h.bridge.callTool('list_threads', {})
    const parsed = JSON.parse((list.content[0] as { text: string }).text)
    expect(parsed.default_thread).toBe('build')
    expect(parsed.threads.find((t: { id: string }) => t.id === 'general')).toMatchObject({
      name: 'Main',
      topic: 'Day to day',
    })
  })

  test('an unsigned, a tampered and an unpinned-device patch are refused and change nothing on disk', async () => {
    h = await startHarness()
    await h.relay.expectFrame('config.sync', () => true, { direction: 'from_bridge' })
    const { cfg, threads } = edited()
    const before = readFileSync(join(h.home, 'config.json'), 'utf8')

    const signed = await h.app.sign({
      v: 1,
      type: 'config.patch',
      id: '01JBF3V7Q8K2M4N6P8R0S2T4AA',
      ts: new Date().toISOString(),
      base_rev: cfg.rev,
      patch: { threads: [threads[0], threads[1]] },
    })
    const unsigned: Record<string, unknown> = { ...signed, id: '01JBF3V7Q8K2M4N6P8R0S2T4AB' }
    delete unsigned.osig
    h.relay.sendToBridge(unsigned, { durable: true })
    expect(await errFor(unsigned.id as string)).toBe('sig_invalid')

    // the relay swaps the colour after the owner signed
    const tampered = {
      ...signed,
      patch: { threads: [{ ...threads[0], color: 'red' }, threads[1]] },
    }
    h.app.sendRaw(JSON.stringify(tampered))
    expect(await errFor(tampered.id as string)).toBe('sig_invalid')

    const rogue = new FakeApp({ relayWs: h.relay.wsBase })
    await rogue.connect()
    const forged = await rogue.sendConfigPatch(cfg.rev, { threads })
    expect(await errFor(forged.id)).toBe('device_not_pinned')
    await rogue.close()

    expect(readFileSync(join(h.home, 'config.json'), 'utf8')).toBe(before)
    expect(h.notes.some((n) => n.content.startsWith('The owner changed threads'))).toBe(false)
  })

  test('a bad colour key is refused as bad_frame and nothing is written', async () => {
    h = await startHarness()
    await h.relay.expectFrame('config.sync', () => true, { direction: 'from_bridge' })
    const cfg = onDisk()
    const threads = cfg.threads.map((t: object) => ({ ...t, color: '#ff0000' }))
    const f = await h.app.sendConfigPatch(cfg.rev, { threads })
    expect(await errFor(f.id)).toBe('bad_frame')
    expect(onDisk().rev).toBe(cfg.rev)
  })

  test('patch semantics per thread: an omitted key keeps its value, null clears it; the sync names the patch', async () => {
    h = await startHarness()
    await h.relay.expectFrame('config.sync', () => true, { direction: 'from_bridge' })
    const { cfg, threads } = edited()
    await h.app.sendConfigPatch(cfg.rev, { threads })
    await h.relay.expectFrame('config.sync', (s) => s.rev === cfg.rev + 1, { direction: 'from_bridge' })
    // an app that knows nothing of color/topic renames build: General keeps pink; build keeps orange
    const plain = onDisk().threads.map(({ color: _c, topic: _t, icon: _i, ...t }: Record<string, unknown>) =>
      t.id === 'build' ? { ...t, name: 'Builds' } : t,
    )
    const f = await h.app.sendConfigPatch(cfg.rev + 1, { threads: plain })
    const sync = await h.relay.expectFrame('config.sync', (s) => s.rev === cfg.rev + 2, { direction: 'from_bridge' })
    expect(sync.applied).toBe(f.id)
    const disk = onDisk()
    expect(disk.threads.find((t: { id: string }) => t.id === 'build')).toMatchObject({
      name: 'Builds',
      color: 'orange',
    })
    expect(disk.threads.find((t: { id: string }) => t.id === 'general')).toMatchObject({
      color: 'pink',
      topic: 'Day to day',
    })
    // a new app clears General's color and topic explicitly
    const cleared = disk.threads.map((t: { id: string }) =>
      t.id === 'general' ? { ...t, color: null, topic: null } : t,
    )
    await h.app.sendConfigPatch(cfg.rev + 2, { threads: cleared })
    await h.relay.expectFrame('config.sync', (s) => s.rev === cfg.rev + 3, { direction: 'from_bridge' })
    const g = onDisk().threads.find((t: { id: string }) => t.id === 'general')
    expect(g.color).toBeUndefined()
    expect(g.topic).toBeUndefined()
    expect(g.icon).toBe('briefcase')
  })

  test('a stale base_rev is refused as config_conflict and the bridge re-sends the current config', async () => {
    h = await startHarness()
    await h.relay.expectFrame('config.sync', () => true, { direction: 'from_bridge' })
    const cfg = onDisk()
    const syncs = () =>
      h.relay.frames.filter((r) => r.direction === 'from_bridge' && r.frame.type === 'config.sync').length
    const before = syncs()
    const f = await h.app.sendConfigPatch(cfg.rev + 5, { default_thread: 'inbox' })
    expect(await errFor(f.id)).toBe('config_conflict')
    await h.relay.expectFrame('config.sync', (x) => x.rev === cfg.rev && syncs() > before, { direction: 'from_bridge' })
    expect(syncs()).toBe(before + 1)
    // the refusal reaches the app BEFORE the refresh: a newer config.sync with no `applied` settles an old-style waiter as saved
    const order = h.relay.frames
      .filter((r) => r.direction === 'from_bridge')
      .map((r) => r.frame.type)
      .filter((t) => t === 'error' || t === 'config.sync')
      .slice(-2)
    expect(order).toEqual(['error', 'config.sync'])
    expect(onDisk().rev).toBe(cfg.rev)
  })
})

describe('create_thread and reserved ids', () => {
  test('an explicit id starting with talos__ is refused and no thread is made', async () => {
    h = await startHarness()
    const r = await h.bridge.callTool('create_thread', { name: 'Setup', id: 'talos__setup' })
    expect(r.isError).toBe(true)
    expect((r.content as Array<{ text?: string }>).map((c) => c.text ?? '').join('')).toContain('talos__')
    expect(onDisk().threads.map((t: { id: string }) => t.id)).not.toContain('talos__setup')
  })
})
