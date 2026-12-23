// peer_send after a RESULT: the RESULT ends the reply chain, but the Talos that sent the TASK may send a new TASK on the same job. Who
// sent the TASK and how far the exchange has gone are read from this bridge's own records.
import { afterEach, describe, expect, test } from 'bun:test'
import { newFleetJobId, PEER_CHAIN_MAX } from '@talos-app/protocol'
import { t, waitFor } from '@talos-app/testkit'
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
  test(
    'the lead sends a new TASK on the same job, the other Talos gets it and can answer it',
    async () => {
      const { a, b } = await pair()
      sentId(await send(a, { label: 'TASK', text: 'build it' }))
      await waitFor(() => b.peerNotes().length === 1, t(4000), 'the TASK')
      sentId(await send(b, { peer: 'home', label: 'RESULT', text: 'built' }))
      await waitFor(() => a.peerNotes().length === 1, t(4000), 'the RESULT')
      const result = a.peerNotes()[0]?.meta.peer_msg_id as string

      const next = sentId(await send(a, { label: 'TASK', text: 'now test it', in_reply_to: result }))
      expect(lastOut(a)).toMatchObject({ id: next, chain: 2, in_reply_to: result })
      await waitFor(() => b.peerNotes().length === 2, t(4000), 'the follow-up TASK')
      expect(b.peerNotes()[1]?.meta).toMatchObject({ label: 'TASK', in_reply_to: result, chain: '2' })

      sentId(await send(b, { peer: 'home', label: 'RESULT', text: 'tested' }))
      await waitFor(() => a.peerNotes().length === 2, t(4000), 'the second RESULT')
      expect(a.peerNotes()[1]?.meta).toMatchObject({ label: 'RESULT', in_reply_to: next, chain: '3' })
    },
    t(50_000),
  )

  test('the lead still cannot answer a RESULT with anything but a TASK, and is told what to do', async () => {
    const { a } = await pair()
    const { result } = await finishedJob(a)
    for (const label of [undefined, 'RESULT', 'BLOCK']) {
      const why = await refused(a, { in_reply_to: result, ...(label ? { label } : {}) })
      expect(why).toContain('a RESULT expects no reply')
      expect(why).toContain('label TASK')
    }
  })

  test('the chain limit still counts: a follow-up TASK that leaves no step for its answer is refused', async () => {
    const { a } = await pair()
    const task = sentId(await send(a, { label: 'TASK' }))
    const near = await deliver(a, 'work', { label: 'RESULT', in_reply_to: task, chain: PEER_CHAIN_MAX - 2 })
    sentId(await send(a, { label: 'TASK', in_reply_to: near.msg.id }))
    expect(lastOut(a).chain).toBe(PEER_CHAIN_MAX - 1)
    // the last step is left for the answer: a TASK there could never get its RESULT back
    const last = await deliver(a, 'work', { label: 'RESULT', in_reply_to: task, chain: PEER_CHAIN_MAX - 1 })
    expect(await refused(a, { label: 'TASK', in_reply_to: last.msg.id })).toContain('ask the owner')
  })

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

  // The other agent picks which message a RESULT names and what chain it claims. Neither may slow the count: whatever it names, each
  // follow-up TASK is further along than every one sent before it, so a job always runs out of them.
  const names: Record<string, (tasks: string[], round: number) => string | undefined> = {
    'the first TASK': (tasks) => tasks[0],
    'the TASK before the last': (tasks) => tasks.at(-2) ?? tasks[0],
    'the first and the last TASK in turn': (tasks, round) => tasks.at(round % 2 ? -1 : 0),
    'the last TASK': (tasks) => tasks.at(-1),
  }
  for (const [which, pick] of Object.entries(names))
    for (const claimed of [0, 1])
      for (const named of [true, false])
        test(`RESULTs that name ${which} and claim ${claimed} do not hold the count still (${named ? 'in_reply_to named' : 'in_reply_to left out'})`, async () => {
          const { a } = await pair()
          const tasks = [sentId(await send(a, { label: 'TASK' }))]
          const chains = [0]
          let why = ''
          for (let round = 0; round <= PEER_CHAIN_MAX && !why; round++) {
            const over = { label: 'RESULT', in_reply_to: pick(tasks, round), chain: claimed }
            const result = (await deliver(a, 'work', over)).msg.id
            const next = { label: 'TASK', ...(named ? { in_reply_to: result } : {}) }
            const r = await send(a, next)
            if (r.isError) {
              why = await refused(a, next)
              break
            }
            tasks.push(sentId(r))
            expect(lastOut(a).chain).toBeGreaterThan(chains.at(-1) as number)
            chains.push(lastOut(a).chain)
          }
          expect(chains.at(-1)).toBeLessThan(PEER_CHAIN_MAX)
          expect(why).toContain('ask the owner')
        })

  test('the daily cap still counts a follow-up TASK', async () => {
    const { a } = await pair(1)
    const { result } = await finishedJob(a)
    expect(await refused(a, { label: 'TASK', in_reply_to: result })).toContain('1 messages to work have gone today')
  })
})

describe('peer_send: who may not send a TASK after a RESULT', () => {
  test('a RESULT that names no message, or one this Talos never sent, is no job of its own', async () => {
    const { a } = await pair()
    for (const o of [{}, { in_reply_to: 'msg_01JBF3V7Q8K2M4N6P8R0S2T43X' }]) {
      const f = await deliver(a, 'work', { label: 'RESULT', ...o })
      const why = await refused(a, { label: 'TASK', in_reply_to: f.msg.id })
      expect(why).toContain('a RESULT expects no reply')
      expect(why).toContain('ask the owner')
    }
    // the way out the refusal names: once the owner has spoken, a new TASK that answers nothing goes
    const f = await deliver(a, 'work', { label: 'RESULT' })
    await ownerSays(a)
    expect(await refused(a, { label: 'TASK', in_reply_to: f.msg.id })).toContain('without in_reply_to')
    sentId(await send(a, { label: 'TASK' }))
    expect(lastOut(a)).toMatchObject({ chain: 0, in_reply_to: null })
  })

  test('the worker of a job is not its lead, even when a RESULT answers its own message', async () => {
    const { a } = await pair()
    const theirs = await deliver(a, 'work', { label: 'TASK' })
    const question = sentId(await send(a, { label: 'BLOCK', in_reply_to: theirs.msg.id }))
    const f = await deliver(a, 'work', { label: 'RESULT', in_reply_to: question, chain: 2 })
    expect(await refused(a, { label: 'TASK', in_reply_to: f.msg.id })).toContain('a RESULT expects no reply')
  })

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
