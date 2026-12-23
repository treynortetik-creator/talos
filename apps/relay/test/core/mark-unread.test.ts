// D36, relay part: `thread.unread` lowers the read mark (the only frame that does; `thread.read` is a max), answers every
// device including the sender, survives a reconnect, and a thread whose counting rows aged out of the 7-day buffer still
// reads as one unread (a manual flag) until the next `thread.read`.
import { type fakeClock, sleep } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

vi.setConfig({ testTimeout: 20_000 })

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

async function world(opts: { clock?: ReturnType<typeof fakeClock> } = {}) {
  relay = await startTestRelay(opts.clock ? { clock: opts.clock } : {})
  const k = kit(relay)
  const a = await k.connectedApp()
  const b = await k.connectedApp()
  const bridge = await k.bridge().connect()
  return { k, a, b, bridge, r: relay }
}
const readyOf = async (k: ReturnType<typeof kit>) => (await k.connectedApp()).rec.of('ready', 'in')[0]

describe('D36 mark unread (real relay)', () => {
  it('lowers the read mark to just under the newest counting row and tells every device, the sender too', async () => {
    const { k, a, b, bridge } = await world()
    bridge.reply('general', 'one')
    bridge.reply('general', 'two')
    const second = await a.expectFrame('reply', (f) => f.message.text === 'two')
    const seq2 = second.relay?.seq as number
    a.send({ type: 'thread.read', thread_id: 'general', up_to_seq: seq2 })
    await b.expectFrame('thread.read', (f) => f.up_to_seq === seq2)
    expect((await readyOf(k))?.unread).toEqual({})

    a.send({ type: 'thread.unread', thread_id: 'general' })
    const mine = await a.expectFrame('thread.unread', (f) => f.count !== undefined)
    const theirs = await b.expectFrame('thread.unread', (f) => f.count !== undefined)
    for (const f of [mine, theirs]) expect(f).toMatchObject({ thread_id: 'general', up_to_seq: seq2 - 1, count: 1 })

    // a reconnecting device sees the same: one unread, and the mark the Timeline draws its "new" line from
    const ready = await readyOf(k)
    expect(ready?.unread).toEqual({ general: 1 })
    expect(ready?.read_upto).toEqual({ general: seq2 - 1 })

    // reading it again raises the mark; and a thread.read BELOW the mark still changes nothing (it is a max)
    b.send({ type: 'thread.read', thread_id: 'general', up_to_seq: seq2 })
    await a.expectFrame('thread.read', (f) => f.up_to_seq === seq2)
    expect((await readyOf(k))?.unread).toEqual({})
    a.send({ type: 'thread.read', thread_id: 'general', up_to_seq: 1 })
    await sleep(80)
    expect((await readyOf(k))?.read_upto).toEqual({ general: seq2 })
  })

  it('a thread.read reaches the other devices with the count the relay still holds, whatever the sender put there', async () => {
    const { k, a, b, bridge } = await world()
    const seqs: number[] = []
    for (const text of ['one', 'two', 'three']) {
      bridge.reply('general', text)
      seqs.push((await a.expectFrame('reply', (f) => f.message.text === text)).relay?.seq as number)
    }
    bridge.reply('general', 'quiet', { silent: true }) // stored above every mark here, never counted
    await a.expectFrame('reply', (f) => f.message.text === 'quiet')
    const [one, , three] = seqs as [number, number, number]

    a.send({ type: 'thread.read', thread_id: 'general', up_to_seq: one, count: 99 })
    expect(await b.expectFrame('thread.read', (f) => f.up_to_seq === one)).toMatchObject({ count: 2 })
    expect((await readyOf(k))?.unread).toEqual({ general: 2 })

    a.send({ type: 'thread.read', thread_id: 'general', up_to_seq: three })
    expect(await b.expectFrame('thread.read', (f) => f.up_to_seq === three)).toMatchObject({ count: 0 })

    // a late mark below the relay's own changes nothing: the count is still the relay's
    a.send({ type: 'thread.read', thread_id: 'general', up_to_seq: one - 1 })
    expect(await b.expectFrame('thread.read', (f) => f.up_to_seq === one - 1)).toMatchObject({ count: 0 })
    // a thread the relay holds nothing for
    a.send({ type: 'thread.read', thread_id: 'constructor', up_to_seq: 1 })
    expect(await b.expectFrame('thread.read', (f) => f.thread_id === 'constructor')).toMatchObject({ count: 0 })
  })

  // #1612: an app ahead of the relay (volume lost or restored) must not leave a mark that hides what comes next.
  it('a thread.read past the newest seq stops at it, for the other devices too, so later replies count', async () => {
    const { k, a, b, bridge, r } = await world()
    bridge.reply('general', 'seen')
    await a.expectFrame('reply', (f) => f.message.text === 'seen')
    const top = r.runtime.store.maxSeq()
    a.send({ type: 'thread.read', thread_id: 'general', up_to_seq: top + 1000 })
    const forwarded = await b.expectFrame('thread.read')
    bridge.reply('general', 'not read yet')
    await a.expectFrame('reply', (f) => f.message.text === 'not read yet')
    expect((await readyOf(k))?.unread).toEqual({ general: 1 })
    expect((await readyOf(k))?.read_upto).toEqual({ general: top })
    expect(forwarded.up_to_seq).toBe(top)
  })
})
