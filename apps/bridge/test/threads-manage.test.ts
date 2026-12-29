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
  return { cfg, threads: [{ ...general, name: 'Main' }, inbox] }
}

describe('thread management via config.patch', () => {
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
