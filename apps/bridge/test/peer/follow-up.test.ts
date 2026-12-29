// peer_send after a RESULT: the RESULT ends the reply chain, but the Talos that sent the TASK may send a new TASK on the same job. Who
// sent the TASK and how far the exchange has gone are read from this bridge's own records.
import { afterEach, describe, expect, test } from 'bun:test'
import { newFleetJobId } from '@talos-app/protocol'
import { deliver, type Install, install, link, linkBoth, ownerSays, text } from './helpers.ts'

let a: Install | undefined
let b: Install | undefined
let c: Install | undefined
afterEach(async () => {
  await a?.stop()
  await b?.stop()
  await c?.stop()
  a = b = c = undefined
})

async function pair(cap?: number) {
  a = await install({ to: () => b })
  b = await install({ to: () => a })
  await linkBoth(a, b, cap ? { cap } : {})
  return { a, b }
}

const send = (h: Install, args: Record<string, unknown>) =>
  h.bridge.callTool('peer_send', { peer: 'work', text: 'a message', ...args })
const sentId = (r: Awaited<ReturnType<typeof send>>): string => {
  expect(r.isError, text(r)).toBeFalsy()
  return /\((msg_[0-9A-Z]{26})\)/.exec(text(r))?.[1] as string
}
const lastOut = (h: Install) =>
  h.bridge.ctx.store.db.query("SELECT * FROM peer_messages WHERE dir = 'out' ORDER BY rowid DESC").get() as {
    id: string
    chain: number
    in_reply_to: string | null
  }
const outCount = (h: Install) =>
  (h.bridge.ctx.store.db.query("SELECT COUNT(*) AS n FROM peer_messages WHERE dir = 'out'").get() as { n: number }).n
const refused = async (h: Install, args: Record<string, unknown>): Promise<string> => {
  const before = outCount(h)
  const r = await send(h, args)
  expect(r.isError, text(r)).toBe(true)
  expect(outCount(h), 'nothing was queued').toBe(before)
  return text(r)
}
/** `a` sends a TASK to work, and work's RESULT for it arrives. */
async function finishedJob(h: Install) {
  const task = sentId(await send(h, { label: 'TASK' }))
  const result = (await deliver(h, 'work', { label: 'RESULT', text: 'done', in_reply_to: task, chain: 1 })).msg.id
  return { task, result }
}

describe('peer_send: a new TASK after a RESULT', () => {
  test('three real rounds of TASK and RESULT reach the limit, then a TASK the owner asked for starts at 0', async () => {
    const { a } = await pair()
    let { result } = await finishedJob(a)
    for (const chain of [2, 4]) {
      const next = sentId(await send(a, { label: 'TASK', in_reply_to: result }))
      expect(lastOut(a).chain).toBe(chain)
      result = (await deliver(a, 'work', { label: 'RESULT', in_reply_to: next })).msg.id
    }
    expect(await refused(a, { label: 'TASK', in_reply_to: result })).toContain('back and forth 5 times')
    await ownerSays(a)
    sentId(await send(a, { label: 'TASK' }))
    expect(lastOut(a)).toMatchObject({ chain: 0, in_reply_to: null })
  })
})

describe('peer_send: who may not send a TASK after a RESULT', () => {
  test("a RESULT that names a TASK sent to another linked agent does not open that agent's job", async () => {
    a = await install()
    b = await install()
    c = await install()
    await link(a, b, { fromCalls: 'work', toCalls: 'home' })
    await link(b, a, { fromCalls: 'home', toCalls: 'work' })
    await link(a, c, { fromCalls: 'play', toCalls: 'house' })
    const task = sentId(await send(a, { peer: 'play', label: 'TASK' }))
    const f = await deliver(a, 'work', { label: 'RESULT', in_reply_to: task })
    await ownerSays(a)
    expect(await refused(a, { label: 'TASK', in_reply_to: f.msg.id })).toContain('a RESULT expects no reply')
    expect(await refused(a, { peer: 'play', label: 'TASK', in_reply_to: f.msg.id })).toContain('goes back to work only')
  })

  test("a fleet job stays the fleet lead thread's: peer_send opens nothing on it", async () => {
    const { a } = await pair()
    const { task, result } = await finishedJob(a)
    a.bridge.ctx.peers?.ledger.openJob({
      job: newFleetJobId(),
      dir: 'out',
      peer: 'work',
      msg_id: task,
      thread: 'trip',
      label: 'TASK',
      at: a.clock.now(),
    })
    expect(await refused(a, { label: 'TASK', in_reply_to: result })).toContain('a RESULT expects no reply')
  })
})
