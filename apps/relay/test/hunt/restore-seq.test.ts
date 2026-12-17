// After `restore-snapshot`, the relay must not hand out seqs the phone has already seen, or the phone's catch-up skips new rows.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { restoreSnapshot } from '../../src/snapshot.ts'
import { startTestRelay, type TestRelay } from '../core/harness.ts'
import { kit } from '../core/helpers.ts'

vi.setConfig({ testTimeout: t(60_000) })
let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

describe('restore-snapshot and the phone catch-up', () => {
  it('a phone that saw seqs past the snapshot still gets replies stored after the restore', async () => {
    relay = await startTestRelay()
    const dir = relay.dir
    const bridgeKey = relay.bridgeKey
    let k = kit(relay)
    const app = await k.connectedApp()
    let bridge = await k.bridge({ verifyOwner: false, autoReply: false }).connect()
    bridge.reply('general', 'before snapshot')
    await app.expectFrame('reply', (f) => f.message.text === 'before snapshot')
    mkdirSync(join(dir, 'snapshots'), { recursive: true })
    const name = 'relay-20261201T000000000Z-before-v9.9.9.sqlite'
    relay.runtime.store.db.prepare('VACUUM INTO ?').run(join(dir, 'snapshots', name))
    for (let i = 0; i < 5; i++) {
      bridge.reply('general', `broken build ${i}`)
      await app.expectFrame('reply', (f) => f.message.text === `broken build ${i}`)
    }
    const seenSeq = app.lastSeq
    await app.close()
    await bridge.close()
    await relay.stopKeepData()
    restoreSnapshot(dir, name)
    relay = await startTestRelay({ dir, bridgeKey })
    k = kit(relay)
    bridge = await k.bridge({ verifyOwner: false, autoReply: false }).connect()
    for (let i = 0; i < 8; i++) bridge.reply('general', `after restore ${i}`)
    const count = () => (relay!.runtime.store.db.prepare('select count(*) n from core_events').get() as { n: number }).n
    await waitFor(() => count() >= 1 + 8, t(10_000))
    const phone = k.app({ lastSeq: seenSeq })
    await phone.connect()
    await sleep(t(500))
    const got = JSON.stringify((phone as unknown as { rec: { frames: unknown[] } }).rec.frames)
    // with or without a reset, every row stored after the restore must reach the phone
    for (let i = 0; i < 8; i++)
      expect(got.includes(`after restore ${i}`), `phone never got "after restore ${i}"`).toBe(true)
  })
})
