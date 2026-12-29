import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newId, runText } from '@talos-app/protocol'
import { FakeApp, t } from '@talos-app/testkit'
import { paneFailLine, paneTransport } from '../src/pane-run.ts'
import { type Harness, sleep, startHarness, systemNotices, waitFor } from './helpers.ts'

// one test's waits (the harness start, the request, the line for the owner, the queue barrier) add up past bun's 5 s default
setDefaultTimeout(t(30_000))

let h: Harness | undefined
let phone: FakeApp | undefined
const original = paneTransport.request
afterEach(async () => {
  paneTransport.request = original
  await phone?.close()
  phone = undefined
  await h?.stop()
  h = undefined
})
const hh = () => h as Harness

const SCRIPT = 'echo hello\nls -la\n'
/** The stand-in app vouches for every id (the witness rule itself is the Swift side's: ShellRunChannelTests). */
const ALL = { includes: () => true } as unknown as string[]
const blockRef = () => ({ message_id: newId('m'), index: 0 })
const paneFrame = (x: FakeApp, script = SCRIPT, extra: Record<string, unknown> = {}, thread = 'general') =>
  x.buildMessage(thread, runText(script, 'sh') as string, {
    intent: 'run',
    run_block: blockRef(),
    run_where: 'pane',
    ...extra,
  })

const notices = systemNotices

/** Everything sent before this has been handled when it returns: frames are taken in order. */
async function afterQueue(x: Harness) {
  const word = `sentinel ${newId('m')}`
  x.app.send(await x.app.buildMessage('general', word))
  await waitFor(() => x.notes.some((n) => n.content === word), t(8000), 'the queue to reach the last message')
}

type Seen = Record<string, unknown>
/**
 * The Mac app, as far as the bridge can tell: it takes the request, and answers like the real one. Its rule is the same: a pane
 * Run runs only for a message id the owner's own click vouched for (`witnessed`); anything else is refused and says why.
 * `down` makes it answer like a socket nobody listens on.
 */
function macApp(witnessed: string[], opts: { down?: boolean; code?: string } = {}): Seen[] {
  const seen: Seen[] = []
  const used = new Set<string>()
  paneTransport.request = async (_ctx, req) => {
    // the channel probe is a request of its own (`pane_status`): the Mac app answers it while it is there
    if (req.op === 'pane_status')
      return opts.down ? { ok: false, code: 'not_running', text: '' } : { ok: true, body: { ok: true } }
    seen.push(req)
    if (opts.down) return { ok: false, code: 'not_running', text: '' }
    if (opts.code) return { ok: false, code: opts.code, text: '' }
    const id = String(req.client_msg_id)
    if (!witnessed.includes(id) || used.has(id))
      return { ok: false, code: 'no_witness', text: "your click in the Mac app didn't come with that Run" }
    used.add(id)
    return { ok: true, body: { ok: true } }
  }
  return seen
}

async function second(x: Harness): Promise<FakeApp> {
  const p = new FakeApp({ relayWs: x.relay.wsBase })
  await p.connect()
  const file = join(x.home, 'devices.json')
  const cur = JSON.parse(readFileSync(file, 'utf8')) as { version: 1; devices: Record<string, unknown>[] }
  cur.devices.push({
    id: p.device.deviceId,
    name: 'Mac app',
    pubkey_jwk: p.device.publicJwk,
    pinned_at: new Date().toISOString(),
  })
  writeFileSync(file, JSON.stringify(cur), { mode: 0o600 })
  return p
}

describe('a pane Run', () => {
  test(
    'a replay, and the same tap under a new frame id, reaches the Mac app once',
    async () => {
      h = await startHarness()
      const seen = macApp(ALL)
      const f = await paneFrame(hh().app)
      hh().app.send(f)
      await waitFor(() => seen.length === 1, t(5000), 'the first request')
      hh().relay.sendToBridge(f as never)
      hh().relay.sendToBridge((await paneFrame(hh().app, SCRIPT, { client_msg_id: f.client_msg_id })) as never)
      await afterQueue(hh())
      expect(seen).toHaveLength(1)
      expect(hh().notes.some((n) => n.content.includes('echo hello'))).toBe(false)
    },
    t(120_000),
  )

  test(
    'signed on a phone, with no click in the Mac app: the app refuses for want of a witness, the owner is told, the agent hears nothing',
    async () => {
      h = await startHarness()
      phone = await second(hh())
      const seen = macApp([]) // nothing was clicked in the Mac app
      const f = await paneFrame(phone)
      phone.send(f)
      await waitFor(() => seen.length === 1, t(5000), 'the request')
      // the bridge passed the phone's message id unchanged; it cannot make the app believe it
      expect(seen[0]?.client_msg_id).toBe(f.client_msg_id)
      await waitFor(() => notices(hh()).length === 1, t(5000), 'the line for the owner')
      expect(notices(hh())[0]).toBe(paneFailLine("your click in the Mac app didn't come with that Run"))
      await afterQueue(hh())
      expect(hh().notes.some((n) => n.content.includes('echo hello') || n.meta.run === 'tap')).toBe(false)
    },
    t(145_000),
  )

  test(
    'a thread with its own session takes a pane Run (no agent is involved) but still refuses a plain one',
    async () => {
      h = await startHarness({
        config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
          ...c,
          threads: [
            ...c.threads,
            {
              id: 'trip',
              name: 'Trip',
              kind: 'fixed',
              order: 5,
              notify: 'all',
              archived: false,
              created_at: '2026-10-28T00:00:00.000Z',
              session: 'dedicated',
            },
          ],
          dedicated: { enabled: true },
        })) as never,
      })
      const seen = macApp(ALL)
      hh().app.send(await paneFrame(hh().app, SCRIPT, {}, 'trip'))
      await waitFor(() => seen.length === 1, t(5000), 'the request')
      expect(seen[0]?.thread_id).toBe('trip')
      hh().app.send(
        await hh().app.buildMessage('trip', runText(SCRIPT, 'sh') as string, { intent: 'run', run_block: blockRef() }),
      )
      await waitFor(() => notices(hh()).length === 1, t(5000), 'the refusal of the plain one')
      expect(notices(hh())[0]).toContain("has its own session, so Run isn't available here")
      expect(seen).toHaveLength(1)
    },
    t(115_000),
  )
})

test.each([['agent'], ['PANE'], ['pane '], ['tmux'], [''], [['pane']], [null], [1]])(
  'run_where %p is a bad frame: sent nowhere, never run by the agent',
  async (v) => {
    h = await startHarness()
    const seen = macApp(ALL)
    hh().app.send(await paneFrame(hh().app, SCRIPT, { run_where: v }))
    await afterQueue(hh())
    await sleep(t(150)) // timing-ok: negative window: after the frame was handled, a refused place still sends nothing
    expect(seen).toHaveLength(0)
    expect(hh().notes.some((n) => n.content.includes('echo hello') || n.meta.run === 'tap')).toBe(false)
  },
  t(105_000),
)
