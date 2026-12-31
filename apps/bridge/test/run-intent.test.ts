import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { closeSync, openSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { newId, RUN_MAX_AGE_MS, runText } from '@talos-app/protocol'
import { type FakeClock, fakeClock, t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { nullLogger } from '../src/log.ts'
import { runCheck } from '../src/run.ts'
import { HARNESS_START_MS, type Harness, sleep, startHarness, systemNotices, waitConsumed, waitFor } from './helpers.ts'
import { durableSqlite } from './sqlite-durable.ts'

setDefaultTimeout(t(30_000)) // a test that starts a harness says HARNESS_START_MS plus its own waits itself

// this file damages history.sqlite on purpose and reopens it: SQLite syncs as the product runs (sqlite-test-seam.ts)
durableSqlite()

let h: Harness | undefined
let b2: Bridge | undefined
afterEach(async () => {
  await b2?.stop()
  b2 = undefined
  await h?.stop()
  h = undefined
})

const HOUR = 3600_000
const SCRIPT = 'echo hello\nls -la\n'

/** The block a tap is for: a message of the agent and a place in it. A fresh message each time unless a test says which. */
const blockRef = (index = 0, message_id: string = newId('m')) => ({ message_id, index })

/** A signed Run frame, built but not sent. By default it is for a block of its own. */
const runFrame = (x: Harness, script = SCRIPT, extra: Record<string, unknown> = {}, thread = 'general') =>
  x.app.buildMessage(thread, runText(script, 'sh') as string, { intent: 'run', run_block: blockRef(), ...extra })
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()

// Everything sent before this has been handled when it returns: frames are taken in order, so a note for a plain message sent last means the ones before it are done.
async function afterQueue(x: Harness) {
  const word = `sentinel ${newId('m')}`
  x.app.send(await x.app.buildMessage('general', word))
  await waitFor(() => x.notes.some((n) => n.content === word), 8000, 'the queue to reach the last message')
}

/** What the owner was told, as system rows in the thread. */
const notices = systemNotices
const runNotes = (x: Harness) => x.notes.filter((n) => n.meta.run === 'tap')

function live(name: string, run: (x: Harness) => Promise<void>, timeout = t(30_000)) {
  test(
    name,
    async () => {
      h = await startHarness()
      await run(h)
    },
    HARNESS_START_MS + timeout,
  )
}

const waitForRefusal = (x: Harness) => waitFor(() => notices(x).length > 0, 5000, 'run refusal')

describe('text that only says it is a Run', () => {
  live('the phrase typed or pasted, with no intent, is plain owner text: no run flag', async (x) => {
    x.app.send(await x.app.buildMessage('general', runText(SCRIPT, 'sh') as string))
    await x.waitNotes(1)
    const n = x.notes[0]
    expect(n?.meta.run).toBeUndefined()
    expect(n?.meta.trust).toBe('owner')
    expect(n?.meta.kind).toBe('text')
  })

  live('an intent added after signing breaks the signature: nothing reaches the agent as a Run', async (x) => {
    const plain = await x.app.buildMessage('general', runText(SCRIPT, 'sh') as string)
    x.app.send({ ...plain, intent: 'run' })
    await afterQueue(x) // the queue has taken the broken frame and moved on to a later message (its note is not a Run)
    expect(runNotes(x)).toHaveLength(0)
    expect(x.notes.some((n) => n.content.includes('echo hello'))).toBe(false)
  })
})

live(
  'a Run signed again (new time) keeps its first signing time: a week-old one is refused, a fresh one is not',
  async (x) => {
    x.app.send(await runFrame(x, SCRIPT, { original_ts: ago(3 * 24 * HOUR) }))
    await waitForRefusal(x)
    expect(notices(x)[0]).toMatch(/more than a day/)
    expect(x.notes).toHaveLength(0)
    x.app.send(await runFrame(x, SCRIPT, { original_ts: ago(2 * HOUR) }))
    await x.waitNotes(1)
    expect(runNotes(x)).toHaveLength(1)
    // a re-signed Run does not get the "older words" line in front of the text: its age was checked, and the text stays whole
    expect(x.notes[0]?.content).toBe(runText(SCRIPT, 'sh') as string)
  },
)

test('a script over a week old, a tap first signed long ago and one from before a history reset do not run', async () => {
  const x = await startHarness({ startBridge: false })
  h = x
  const { ctx } = x.bridge
  const says = async (o: Record<string, unknown>) => {
    const r = runCheck(ctx, (await runFrame(x, SCRIPT, o)) as never)
    return 'line' in r ? r.line : 'runs'
  }
  expect(await says({})).toBe('runs')
  const old = `m_${'0'.repeat(10)}ABCDEFGHJKMNPQRS` // an id of 1970
  expect(await says({ run_block: blockRef(0, old) })).toContain('over a week old')
  expect(await says({ ts: ago(RUN_MAX_AGE_MS + 60_000), original_ts: ago(1000) })).toContain('more than a day ago')
  ctx.store.kvSet('history_reset_at', ago(300_000))
  expect(await says({ original_ts: ago(600_000) })).toContain('history was reset')
})

describe('a tap carries nothing but the script', () => {
  const att = {
    media_id: newId('md'),
    kind: 'file',
    role: 'attachment',
    mime: 'text/plain',
    name: 'a.txt',
    size: 3,
    sha256: 'a'.repeat(64),
  }
  const extras: Array<[string, Record<string, unknown>]> = [
    ['an attachment', { attachments: [att] }],
    ['an attached memory note', { refs: [{ kind: 'memory', root_id: 'r_1', path: 'a.md', sha256: 'a'.repeat(64) }] }],
    ['shared material', { share_content: { text: 'x' } }],
    ['a reply', { reply_to: newId('m') }],
  ]
  live('each extra is refused, the owner is told, the agent hears nothing', async (x) => {
    for (const [i, [name, extra]] of extras.entries()) {
      const tap = await runFrame(x, SCRIPT, extra)
      x.app.send(tap)
      await waitConsumed(x, tap.id, 5000)
      expect(notices(x), name).toHaveLength(i + 1)
      expect(notices(x)[i], name).toMatch(/shape/)
      expect(x.notes, name).toHaveLength(0)
    }
  })
})

live('a Run without the block it is for is refused, and the agent hears nothing', async (x) => {
  x.app.send(await x.app.buildMessage('general', runText(SCRIPT, 'sh') as string, { intent: 'run' }))
  await waitForRefusal(x)
  expect(notices(x)[0]).toMatch(/does not say which block/)
  expect(runNotes(x)).toHaveLength(0)
})

describe('once only', () => {
  live('a hand-over that fails (a crash after the mark) loses the Run: the replay does not run it', async (x) => {
    const f = await runFrame(x)
    let boom = true
    x.bridge.setEmit(async (n) => {
      if (boom) throw new Error('the agent link broke')
      x.notes.push(n)
    })
    x.app.send(f)
    await waitFor(() => x.bridge.ctx.store.hasSeen(f.client_msg_id as string), 5000, 'the mark')
    boom = false
    x.relay.sendToBridge(f as never) // the relay never saw it consumed, so it sends it again
    const again = await runFrame(x, SCRIPT, { client_msg_id: f.client_msg_id })
    x.relay.sendToBridge(again as never) // and signed again, same message
    // start point: the bridge has CONSUMED the last replay (its 'delivered' ack only says it arrived; a sentinel message would be a note, and this test counts notes)
    await waitConsumed(x, again.id)
    expect(x.notes).toHaveLength(0)
  })

  live('a replayed Run, and the same Run under a new frame id, reach the agent once', async (x) => {
    const f = await runFrame(x)
    x.app.send(f)
    await x.waitNotes(1)
    x.relay.sendToBridge(f as never)
    x.relay.sendToBridge({ ...(await runFrame(x)), client_msg_id: f.client_msg_id } as never)
    await afterQueue(x) // both replays are behind the queue's last message (its note is not a Run)
    expect(runNotes(x)).toHaveLength(1)
  })
})

const PAGE = 4096
function smashRoot(path: string, table: string) {
  const db = new Database(path)
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const root = (db.query('SELECT rootpage AS r FROM sqlite_master WHERE name = ?').get(table) as { r: number }).r
  db.close()
  const fd = openSync(path, 'r+')
  writeSync(fd, Buffer.alloc(PAGE, 0xff), 0, PAGE, (root - 1) * PAGE)
  closeSync(fd)
}

async function restartWithResetHistory(x: Harness) {
  await x.bridge.stop()
  Bun.gc(true)
  smashRoot(join(x.home, 'history.sqlite'), 'messages')
  const clock = fakeClock(new Date().toISOString())
  const env = loadEnv({ TALOS_APP_HOME: x.home, TALOS_APP_RELAY_URL: x.relay.httpUrl, TALOS_APP_BRIDGE: '1' })
  const b = await Bridge.create({ env, logger: nullLogger, clock, inbound: { settleMs: 20, maxSettleMs: 200 } })
  const notes: Array<{ content: string; meta: Record<string, string> }> = []
  b.setEmit(async (n) => void notes.push(n))
  b2 = b
  b.start()
  await ticking(clock, () => b.client?.connected === true, 'the second bridge to connect')
  return { b, clock, notes }
}

async function ticking(clock: FakeClock, cond: () => boolean, what: string) {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > t(20_000)) throw new Error(`timed out waiting for ${what}`)
    clock.advance(50)
    await sleep(20)
  }
}

live(
  'the new history has forgotten it was handed over, so it is refused, not run again',
  async (x) => {
    const f = await runFrame(x)
    x.app.send(f)
    await x.waitNotes(1)
    const { b, clock, notes } = await restartWithResetHistory(x)
    expect(b.ctx.store.kvGet('history_reset_at')).toBeDefined()
    const before = notices(x).length
    x.relay.sendToBridge(f as never)
    // wait for the refusal itself: the restarted bridge's own startup notice can land in this window and is not it
    await ticking(
      clock,
      () =>
        notices(x)
          .slice(before)
          .some((n) => /history was reset/.test(n)),
      'the refusal',
    )
    expect(notes.filter((n) => n.meta.run !== undefined || n.content.includes('echo hello'))).toHaveLength(0)
  },
  t(60_000),
)
