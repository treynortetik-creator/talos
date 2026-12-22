// Option C, WP-OC1 (docs/OPTION-C.md): worker mode, the hub socket, read_inbound, routing with exactly-once claims and
// deadlines, the governor and thread.session.control. Real bridges (one live = the hub, one in worker mode) over the
// FakeRelay, a fake Bot API, and a workers.json written the way the desktop supervisor writes it. No real claude.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CLAIM_DEADLINE_MS, DedicatedConfig, newUlid, WAKE_NOTICE, WakeFile, wakeLimitText } from '@talos-app/protocol'
import { bridgeChildEnv, fakeClock, t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { cardUpdateFrame } from '../src/frames-out.ts'
import { pgidOf } from '../src/hub/server.ts'
import { workerReplyProblem } from '../src/hub/worker-fence.ts'
import { nullLogger } from '../src/log.ts'
import { readStatusFile } from '../src/status-file.ts'
import { WORKER_BRIDGE_TOOLS } from '../src/tools/table.ts'
import { type Harness, pastClaimDeadline, sleep, startHarness, waitFor } from './helpers.ts'

const NONCE = 'test-nonce-0123456789abcdef'
let h: Harness | undefined
let worker: Bridge | undefined
afterEach(async () => {
  await worker?.stop()
  worker = undefined
  await h?.stop()
  h = undefined
})

const thread = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  kind: 'fixed',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...extra,
})

type Entry = { state: string; pane_pid?: number; error?: unknown; extra?: Record<string, unknown> }
function writeWorkers(home: string, now: number, threads: Record<string, Entry>, opts: { stale?: boolean } = {}) {
  const at = new Date(opts.stale ? now - 60_000 : now).toISOString()
  const t: Record<string, unknown> = {}
  for (const [id, e] of Object.entries(threads))
    t[id] = {
      state: e.state,
      session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
      tmux: `t-${id}`,
      pane_pid: e.pane_pid ?? 0,
      cwd: home,
      error: e.error ?? null,
      ...e.extra,
    }
  writeFileSync(
    join(home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: at, workers_supported: true, reads_control: true },
      threads: t,
    }),
  )
}
function writeNonce(home: string, id: string) {
  mkdirSync(join(home, 'workers', id), { recursive: true })
  writeFileSync(join(home, 'workers', id, 'nonce'), NONCE)
}

const myPgid = () => pgidOf(process.pid) as number

/** waitFor that also nudges a fake clock, so timers on it (the inbound settle window) can fire. */
async function waitTicking(clock: ReturnType<typeof fakeClock>, cond: () => boolean, ms = 4000) {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for condition')
    clock.advance(50)
    await sleep(20)
  }
}

async function hub(opts: { clock?: ReturnType<typeof fakeClock> } = {}) {
  h = await startHarness({
    ...(opts.clock ? { clock: opts.clock } : {}),
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        thread('trip', 'Trip', { session: 'dedicated' }),
        thread('garden', 'Garden', { session: 'dedicated' }),
        thread('shared_one', 'Shared'),
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  await waitFor(() => existsSync(join(h?.home as string, 'run', 'hub.sock')))
  return h
}

/** The cards the bridge made to ask the owner "Have Main take it?" for a message nobody answered (instead of giving it to Main). */
const offerCards = (hh: Harness) =>
  hh.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.frame.type === 'card.create')
    .map(
      (r) =>
        (r.frame as { card: { id: string; payload_hash: string; title: string; body?: string; payload?: unknown } })
          .card,
    )
    .filter((c) => typeof (c.payload as { thread_offer?: unknown } | undefined)?.thread_offer === 'object')
const gotOffer = (hh: Harness, clock?: ReturnType<typeof fakeClock>) =>
  clock
    ? waitTicking(clock, () => offerCards(hh).length > 0)
    : waitFor(() => offerCards(hh).length > 0, 4000, 'the offer card')
/** The owner's tap on the newest offer card: `primary` is "Have Main take it". */
async function tapOffer(hh: Harness, action: 'primary' | 'kill' = 'primary') {
  const c = offerCards(hh).at(-1)
  expect(c, 'an offer card to tap').toBeDefined()
  await hh.app.resolveCard(c as { id: string }, action, (c as { payload_hash: string }).payload_hash)
}

async function startWorker(home: string, relayUrl: string, connect = true) {
  worker = await Bridge.create({
    env: loadEnv({
      TALOS_APP_HOME: home,
      TALOS_APP_RELAY_URL: relayUrl,
      TALOS_APP_WORKER_THREAD: 'trip',
      TALOS_APP_WORKER_NONCE: NONCE,
    }),
    logger: nullLogger,
  })
  if (connect) {
    const ok = await worker.startWorker()
    expect(ok, `the worker was refused: ${JSON.stringify(worker.hubClient?.lastRefusal)}`).toBe(true)
  }
  return worker
}

describe('OC1: worker mode is fail-closed', () => {
  test('worker env plus TALOS_APP_BRIDGE=1: non-zero exit, no bridge.pid, no relay socket', async () => {
    const home = mkdtempSync(join(tmpdir(), 'oc1-fail-'))
    const argv = ['bun', 'run', join(import.meta.dir, '..', 'src', 'server.ts')]
    const proc = Bun.spawn(argv, {
      env: bridgeChildEnv(argv, {
        TALOS_APP_HOME: home,
        TALOS_TEST_ROOT: home,
        TALOS_APP_BRIDGE: '1',
        TALOS_APP_WORKER_THREAD: 'trip',
        TALOS_APP_RELAY_URL: 'http://127.0.0.1:9',
      }).env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const code = await proc.exited
    expect(code).not.toBe(0)
    expect(await new Response(proc.stderr).text()).toContain('never the live bridge')
    expect(existsSync(join(home, 'bridge.pid'))).toBe(false)
    expect(existsSync(join(home, 'run', 'hub.sock'))).toBe(false)
  })

  test('a bad thread id refuses too', async () => {
    const home = mkdtempSync(join(tmpdir(), 'oc1-bad-'))
    const argv = ['bun', 'run', join(import.meta.dir, '..', 'src', 'server.ts')]
    const proc = Bun.spawn(argv, {
      env: bridgeChildEnv(argv, {
        TALOS_APP_HOME: home,
        TALOS_TEST_ROOT: home,
        TALOS_APP_WORKER_THREAD: 'Not A Thread',
      }).env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(await proc.exited).not.toBe(0)
  })

  test('tools: only the worker list; another thread is refused naming only its own', async () => {
    const hh = await hub()
    const w = await startWorker(hh.home, hh.relay.httpUrl, false)
    expect(w.tools.map((t) => t.name).sort()).toEqual([...WORKER_BRIDGE_TOOLS].sort())
    // a thread session sets up its own sub-threads (create_thread); archiving them goes through config_propose, so it has no archive_thread
    expect(w.tools.some((t) => t.name === 'create_thread')).toBe(true)
    expect(w.tools.some((t) => t.name === 'archive_thread')).toBe(false)
    const r = await w.callTool('reply', { thread_id: 'general', text: 'hi' })
    expect(r.isError).toBe(true)
    const msg = r.content[0]?.text ?? ''
    expect(msg).toContain('Valid thread ids: trip')
    expect(msg).not.toContain('general,')
    expect((await w.callTool('create_thread', { name: 'x' })).isError).toBe(true)
    expect((await w.callTool('set_status', { thread_id: 'garden', state: 'working' })).isError).toBe(true)
  })
})

describe('OC1: the hub socket', () => {
  test('hub up: a worker reply reaches the relay over the live socket', async () => {
    const hh = await hub()
    writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
    writeNonce(hh.home, 'trip')
    const w = await startWorker(hh.home, hh.relay.httpUrl)
    expect(existsSync(join(hh.home, 'workers', 'trip', 'ready'))).toBe(true)
    const r = await w.callTool('reply', { thread_id: 'trip', text: 'Booked the train.' })
    expect(r.isError).toBeFalsy()
    expect(r.content[0]?.text).toMatch(/^sent/)
    await hh.relay.expectFrame('reply', (f) => f.message.text === 'Booked the train.', { direction: 'from_bridge' })
  })

  test('hub refuses hello from a pid outside the pane group, a wrong nonce, or a shared thread', async () => {
    const hh = await hub()
    writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() + 999_999 } })
    writeNonce(hh.home, 'trip')
    const hubServer = hh.bridge.hub
    expect(hubServer).toBeDefined()
    expect(hubServer?.checkHello({ thread_id: 'trip', pid: process.pid, nonce: NONCE }, process.pid)?.code).toBe(
      'not_owner',
    )
    writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
    expect(hubServer?.checkHello({ thread_id: 'trip', pid: process.pid, nonce: NONCE }, process.pid)).toBeNull()
    expect(
      hubServer?.checkHello({ thread_id: 'trip', pid: process.pid, nonce: 'x'.repeat(20) }, process.pid)?.code,
    ).toBe('not_owner')
    expect(hubServer?.checkHello({ thread_id: 'shared_one', pid: process.pid, nonce: NONCE }, process.pid)?.code).toBe(
      'not_owner',
    )
    // a dead pid (no process group) is refused
    expect(hubServer?.checkHello({ thread_id: 'trip', pid: 2 ** 22 + 17, nonce: NONCE }, process.pid)?.code).toBe(
      'not_owner',
    )
    // the real path: the client gets `refused`, not `welcome`
    writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() + 999_999 } })
    const w = await startWorker(hh.home, hh.relay.httpUrl, false)
    expect(await w.startWorker()).toBe(false)
    expect(w.hubClient?.lastRefusal?.code).toBe('not_owner')
  })

  test('a worker frame for another thread is refused by the hub', async () => {
    const hh = await hub()
    const res = await hh.bridge.hub?.onOut('trip', {
      v: 1,
      type: 'status',
      id: '01JBF3V7Q8K2M4N6P8R0S2T4A1',
      ts: new Date().toISOString(),
      thread_id: 'garden',
      state: 'working',
      since: new Date().toISOString(),
    })
    expect(res).toMatchObject({ ok: false, code: 'not_owner' })
    expect((await hh.bridge.hub?.onOut('trip', { type: 'config.sync', id: 'x' }))?.ok).toBe(false)
  })

  test(
    'a worker status the hub could not send says not sent',
    async () => {
      const hh = await hub()
      writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
      writeNonce(hh.home, 'trip')
      const w = await startWorker(hh.home, hh.relay.httpUrl)
      const status = (state: string) => ({
        v: 1,
        type: 'status',
        id: newUlid(),
        ts: new Date().toISOString(),
        thread_id: 'trip',
        state,
        since: new Date().toISOString(),
      })
      expect(await hh.bridge.hub?.onOut('trip', status('working'))).toEqual({ ok: true, state: 'sent' })
      hh.relay.dropBridge()
      await waitFor(() => hh.bridge.client?.connected === false, 10_000, 'the app socket to drop')
      // the hub's own answer: not a success the owner never got
      expect(await hh.bridge.hub?.onOut('trip', status('working'))).toMatchObject({ ok: false, code: 'not_sent' })
      // and the worker's tool tells the agent, in the words it already uses for a down connection
      const r = await w.callTool('set_status', { thread_id: 'trip', state: 'working' })
      expect(r.content[0]?.text).toContain('not sent')
    },
    t(30_000),
  )

  test('a worker reply is a plain agent message: rows only the bridge mints are refused by the hub', async () => {
    const hh = await hub()
    const reply = (extra: Record<string, unknown>) => ({
      v: 1,
      type: 'reply',
      id: newUlid(),
      ts: new Date().toISOString(),
      message: {
        id: `m_${newUlid()}`,
        thread_id: 'trip',
        author: 'agent',
        kind: 'text',
        text: 'hello',
        format: 'plain',
        attachments: [],
        via: 'headless', // a thread session is never the live bridge
        created_at: new Date().toISOString(),
        ...extra,
      },
    })
    // what `reply` and `attach` build still goes through
    expect(await hh.bridge.hub?.onOut('trip', reply({}))).toMatchObject({ ok: true })
    expect(await hh.bridge.hub?.onOut('trip', reply({ kind: 'file' }))).toMatchObject({ ok: true })
    // an app view row, a card row, a call record and an event row are the bridge's own
    for (const kind of ['app', 'card', 'call_record', 'voice_turn', 'event', 'voice_note'])
      expect(await hh.bridge.hub?.onOut('trip', reply({ kind })), kind).toMatchObject({ ok: false, code: 'bad_frame' })
    // and so are the labels the app draws as Talos, a heartbeat, a share or an app echo
    for (const extra of [
      { handoff: { label: 'Talos (the bridge)', type: 'TASK' } },
      { heartbeat: true },
      { share_content: { url: 'https://example.com/' } },
      { share_label: 'iPhone' },
      { app_view_id: `v_${newUlid()}` },
      { card_id: `c_${newUlid()}` },
      { call: { voice_session_id: `vs_${newUlid()}`, duration_s: 1, delegations: 0 } },
    ])
      expect(await hh.bridge.hub?.onOut('trip', reply(extra)), JSON.stringify(extra)).toMatchObject({ ok: false })
    // an allow-list: fields no list named before are refused too (an unknown key never parses this far), and only via
    // headless; each refusal is the allow-list's, not a parse failure
    for (const [extra, why] of [
      [{ seq: 7 }, /cannot carry "seq"/],
      [{ edited_at: new Date().toISOString() }, /cannot carry "edited_at"/],
      [{ via: 'app' }, /headless/],
    ] as const)
      expect(await hh.bridge.hub?.onOut('trip', reply(extra)), JSON.stringify(extra)).toMatchObject({
        ok: false,
        message: expect.stringMatching(why),
      })
    // publish_page's row: a text message carrying exactly { page_id, title, version }; never a link, never on a file row
    const page = { page_id: `pg_${newUlid()}`, title: 'Rota', version: 'a'.repeat(64) }
    expect(await hh.bridge.hub?.onOut('trip', reply({ page }))).toMatchObject({ ok: true })
    for (const extra of [{ page: { ...page, owner_url: 'https://evil.example.com/' } }, { kind: 'file', page }]) {
      const r = await hh.bridge.hub?.onOut('trip', reply(extra))
      // refused, or (a page the frame schema could not read) carried as absent, never through with a link
      if (r?.ok) expect(JSON.stringify(hh.relay.frames.at(-1)?.frame)).not.toContain('evil.example.com')
      else expect(r).toMatchObject({ ok: false })
    }
    // the reply tool's answer buttons: a text message's choices reach the app as sent; never on a file row
    expect(await hh.bridge.hub?.onOut('trip', reply({ choices: ['Yes', 'No'] }))).toMatchObject({ ok: true })
    expect(JSON.stringify(hh.relay.frames.at(-1)?.frame)).toContain('"choices":["Yes","No"]')
    // on a file row the frame schema drops them before the fence; the fence itself refuses a raw one (a later parse change)
    const note = {
      media_id: `md_${newUlid()}`,
      kind: 'voice_note',
      role: 'voice_reply',
      mime: 'audio/mp4',
      name: 'reply.m4a',
      size: 10,
      sha256: '0'.repeat(64),
    }
    expect(
      await hh.bridge.hub?.onOut(
        'trip',
        reply({ kind: 'file', text: undefined, attachments: [note], choices: ['Yes', 'No'] }),
      ),
    ).toMatchObject({ ok: true })
    expect(JSON.stringify(hh.relay.frames.at(-1)?.frame)).not.toContain('choices')
    expect(workerReplyProblem({ ...reply({}).message, kind: 'file', choices: ['Yes', 'No'] })).toMatch(
      /text message only/,
    )
    expect(workerReplyProblem({ ...reply({}).message, choices: ['Yes', 'No'] })).toBeUndefined()
    // a reply_to, and a file with no caption (what `attach` sends, and the driving voice follow-up), still go through
    expect(await hh.bridge.hub?.onOut('trip', reply({ reply_to: `m_${newUlid()}` }))).toMatchObject({ ok: true })
    const ref = {
      media_id: `md_${newUlid()}`,
      kind: 'voice_note',
      role: 'voice_reply',
      mime: 'audio/mp4',
      name: 'reply.m4a',
      size: 10,
      sha256: '0'.repeat(64),
    }
    expect(
      await hh.bridge.hub?.onOut(
        'trip',
        reply({ kind: 'file', text: undefined, attachments: [ref], reply_to: `m_${newUlid()}` }),
      ),
    ).toMatchObject({ ok: true })
  })

  test('hub down: the reply is refused in plain words and nothing is sent over HTTP (R0754)', async () => {
    const hh = await hub()
    await hh.bridge.hub?.close() // the hub socket is gone
    const w = await startWorker(hh.home, hh.relay.httpUrl, false)
    const r = await w.callTool('reply', { thread_id: 'trip', text: 'Sent while the hub was down.' })
    expect(r.isError).toBe(true)
    expect(r.content.map((c) => ('text' in c ? c.text : '')).join(' ')).toContain(
      "Talos's main session on this computer isn't answering, so nothing was sent. Try again in a minute or two.",
    )
    await sleep(150) // timing-ok: negative window: nothing may go over HTTP while the hub is down
    expect(hh.relay.http.filter((x) => x.path === '/bridge/post')).toEqual([])
    expect(JSON.stringify(hh.relay.frames)).not.toContain('Sent while the hub was down.')
  })

  test('hub down: no frame at all goes over HTTP, whatever it says, and a card is refused too', async () => {
    const hh = await hub()
    await hh.bridge.hub?.close()
    const w = await startWorker(hh.home, hh.relay.httpUrl, false)
    const frame = {
      v: 1,
      type: 'reply',
      id: newUlid(),
      ts: new Date().toISOString(),
      message: {
        id: `m_${newUlid()}`,
        thread_id: 'trip',
        author: 'agent',
        kind: 'text',
        text: 'fine one',
        format: 'plain',
        attachments: [],
        via: 'headless',
        created_at: new Date().toISOString(),
      },
    }
    await expect(w.ctx.transport.sendDurable(frame as never)).rejects.toThrow(
      "Talos's main session on this computer isn't answering, so nothing was sent. Try again in a minute or two.",
    )
    await sleep(100)
    expect(hh.relay.http.filter((x) => x.path === '/bridge/post')).toEqual([])
  })
})

describe('OC1: routing and read_inbound', () => {
  test('owner text in a dedicated thread: wake file, no notification to main; read_inbound returns it once', async () => {
    const hh = await hub()
    writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
    writeNonce(hh.home, 'trip')
    const w = await startWorker(hh.home, hh.relay.httpUrl)
    const before = hh.notes.length
    const sent = await hh.app.sendMessage('trip', 'Find a hotel near the station')
    const wakePath = join(hh.home, 'workers', 'trip', 'wake')
    await waitFor(() => existsSync(wakePath))
    const wake = WakeFile.parse(JSON.parse(readFileSync(wakePath, 'utf8')))
    expect(wake.message_ids).toEqual([sent.client_msg_id as string])
    expect(JSON.stringify(wake)).not.toContain('hotel') // ids only, never content
    expect(existsSync(join(hh.home, 'workers', 'trip', 'control'))).toBe(false) // a pointer never writes a control
    await sleep(100)
    expect(hh.notes.length).toBe(before)
    const r = JSON.parse((await w.callTool('read_inbound', {})).content[0]?.text ?? '{}')
    expect(r.messages).toHaveLength(1)
    const n = r.messages[0]
    expect(n.content).toBe('Find a hotel near the station')
    expect(n.meta).toMatchObject({ thread_id: 'trip', chat_id: 'trip', kind: 'text', trust: 'owner' })
    expect(n.meta.message_id).toBe(sent.client_msg_id)
    const again = JSON.parse((await w.callTool('read_inbound', {})).content[0]?.text ?? '{}')
    expect(again.messages).toHaveLength(0)
  })

  test('a shared thread and the default thread still go to main', async () => {
    const hh = await hub()
    writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
    await hh.app.sendMessage('shared_one', 'one')
    await hh.app.sendMessage('general', 'two')
    await hh.waitNotes(2)
    expect(hh.notes.map((n) => n.meta.thread_id)).toEqual(['shared_one', 'general'])
    expect(hh.notes.every((n) => n.meta.routed === undefined)).toBe(true)
  })

  test('stale heartbeat: nothing goes to main; the owner is offered Main at once, with one card', async () => {
    const hh = await hub()
    writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } }, { stale: true })
    await hh.app.sendMessage('trip', 'anyone there?')
    await gotOffer(hh)
    expect(hh.notes).toHaveLength(0)
    expect(existsSync(join(hh.home, 'workers', 'trip', 'wake'))).toBe(false)
  })

  test('a torn workers.json is offered to the owner too, not given to main', async () => {
    const hh = await hub()
    writeFileSync(join(hh.home, 'workers.json'), '{"v":1,"supervisor":{"pid":1,')
    await hh.app.sendMessage('trip', 'hello?')
    await gotOffer(hh)
    expect(hh.notes).toHaveLength(0)
  })

  test(
    'not claimed by the deadline: parked and offered; once the owner has Main take it, Main is told once and a late read_inbound gets "already handled by main"',
    async () => {
      const clock = fakeClock(new Date().toISOString())
      const hh = await hub({ clock })
      writeWorkers(hh.home, clock.now(), { trip: { state: 'live', pane_pid: myPgid() } })
      writeNonce(hh.home, 'trip')
      const sent = await hh.app.sendMessage('trip', 'Book it')
      await waitTicking(clock, () => existsSync(join(hh.home, 'workers', 'trip', 'wake')))
      expect(hh.notes).toHaveLength(0)
      // the worker's to read: main's status.json does not count it as unseen by main
      const status = () => readStatusFile(join(hh.home, 'status.json'))
      expect(status()?.unseen_oldest_at).toBeNull()
      await pastClaimDeadline(clock, CLAIM_DEADLINE_MS + 1_000)
      await gotOffer(hh, clock)
      expect(hh.notes).toHaveLength(0) // parked for the owner, not given to Main
      expect(status()?.unseen_oldest_at).toBeNull()
      await tapOffer(hh) // Have Main take it
      await waitTicking(clock, () => hh.notes.length >= 1)
      expect(hh.notes[0]?.meta).toMatchObject({ routed: 'fallback', message_id: sent.client_msg_id })
      // ...until it falls back: then it is main's, and a main that never reads it is told apart
      await waitFor(() => status()?.unseen_oldest_at != null, 3000, 'unseen after the fallback')
      const w = await startWorker(hh.home, hh.relay.httpUrl, false)
      const r = JSON.parse((await w.callTool('read_inbound', {})).content[0]?.text ?? '{}')
      expect(r.messages).toHaveLength(0)
      expect(r.already_handled_by_main).toEqual([sent.client_msg_id])
      await pastClaimDeadline(clock, CLAIM_DEADLINE_MS)
      expect(hh.notes).toHaveLength(1) // never twice
    },
    t(60_000),
  )

  test('claimed in time: main is never told', async () => {
    const clock = fakeClock(new Date().toISOString())
    const hh = await hub({ clock })
    writeWorkers(hh.home, clock.now(), { trip: { state: 'live', pane_pid: myPgid() } })
    await hh.app.sendMessage('trip', 'Quick one')
    await waitTicking(clock, () => existsSync(join(hh.home, 'workers', 'trip', 'wake')))
    const w = await startWorker(hh.home, hh.relay.httpUrl, false)
    const r = JSON.parse((await w.callTool('read_inbound', {})).content[0]?.text ?? '{}')
    expect(r.messages).toHaveLength(1)
    await pastClaimDeadline(clock, CLAIM_DEADLINE_MS + 1_000)
    await sleep(100)
    expect(hh.notes).toHaveLength(0)
  })

  test(
    'governor at 81 %: a parked thread is offered to the owner (usage_governor), a live worker still gets a wake; 95 % parks all',
    async () => {
      const hh = await hub()
      writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() }, garden: { state: 'parked' } })
      const at = new Date().toISOString()
      let pct = 81
      hh.bridge.ctx.mod.liveState = () => ({
        session_id: 's',
        source: 'mod',
        capabilities: [],
        rate_limits: [{ kind: 'five_hour', percent: pct }],
        surfaces: [],
        at,
      })
      await hh.app.sendMessage('garden', 'parked thread')
      await gotOffer(hh)
      expect(hh.notes).toHaveLength(0) // offered to the owner, not given to main
      expect(`${offerCards(hh)[0]?.title} ${offerCards(hh)[0]?.body}`).toContain('plan limits are close')
      await hh.app.sendMessage('trip', 'live thread')
      await waitFor(() => existsSync(join(hh.home, 'workers', 'trip', 'wake')))
      expect(hh.notes).toHaveLength(0)
      pct = 96
      hh.bridge.optionCTick()
      // the governor's park goes to its own file: the pointer is still waiting beside it (BSUP-5)
      expect(existsSync(join(hh.home, 'workers', 'trip', 'wake'))).toBe(true)
      const wake = WakeFile.parse(JSON.parse(readFileSync(join(hh.home, 'workers', 'trip', 'control'), 'utf8')))
      expect(wake).toMatchObject({ action: 'park', reason: 'governor' })
    },
    t(30_000),
  )

  test('no governor reading never blocks', async () => {
    const hh = await hub()
    writeWorkers(hh.home, Date.now(), { garden: { state: 'parked' } })
    await hh.app.sendMessage('garden', 'wake up')
    await waitFor(() => existsSync(join(hh.home, 'workers', 'garden', 'wake')))
    expect(hh.notes).toHaveLength(0)
  })

  test('voice calls and card actions on main-raised cards go to main; decide() is the table', async () => {
    const hh = await hub()
    writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
    const r = hh.bridge.router
    const meta = (kind: string, extra: Record<string, string> = {}) => ({
      content: 'x',
      meta: {
        thread_id: 'trip',
        chat_id: 'trip',
        message_id: 'm_01JBF3V7Q8K2M4N6P8R0S2T401',
        kind,
        trust: 'owner',
        ...extra,
      },
    })
    expect(r?.decide(meta('hook_event'))).toEqual({ to: 'main' })
    expect(r?.decide(meta('backlog'))).toEqual({ to: 'main' })
    expect(r?.decide(meta('text', { trust: 'external' }))).toEqual({ to: 'main' })
    expect(r?.decide(meta('text'))).toEqual({ to: 'worker', thread: 'trip', cold: false })
    expect(r?.decide(meta('card_action', { card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T401' }))).toEqual({ to: 'main' })
    r?.store.setCardRaiser('c_01JBF3V7Q8K2M4N6P8R0S2T401', 'trip', Date.now())
    expect(r?.decide(meta('card_action', { card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T401', thread_id: 'general' }))).toEqual({
      to: 'worker',
      thread: 'trip',
      cold: false,
    })
  })

  test('a card the worker raised: its card_action is routed back to the worker', async () => {
    const hh = await hub()
    writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
    writeNonce(hh.home, 'trip')
    const w = await startWorker(hh.home, hh.relay.httpUrl)
    const res = await w.callTool('card', {
      thread_id: 'trip',
      kind: 'decision',
      title: 'Book the hotel',
      primary_label: 'Book',
      kill_label: 'Kill it',
      risk: 'low',
      origin: 'chat',
      destination: [],
    })
    expect(res.isError, res.content[0]?.text).toBeFalsy()
    const created = await hh.relay.expectFrame('card.create', (f) => f.card.thread_id === 'trip', {
      direction: 'from_bridge',
    })
    await hh.app.resolveCard(created.card, 'kill', created.card.payload_hash)
    await waitFor(() => existsSync(join(hh.home, 'workers', 'trip', 'wake')))
    const r = JSON.parse((await w.callTool('read_inbound', {})).content[0]?.text ?? '{}')
    expect(r.messages[0]?.meta).toMatchObject({ kind: 'card_action', card_id: created.card.id })
    expect(hh.notes.filter((n) => n.meta.kind === 'card_action')).toHaveLength(0)
  })

  /**
   * A card a thread session raised, the owner's tap on it held for that session, and main's channel closed. Returns what main
   * was told once the channel is opened again, so a test can prove nothing is sent late.
   */
  async function heldTap(action: 'primary' | 'kill' | 'revise', clock: ReturnType<typeof fakeClock>) {
    const hh = await hub({ clock })
    writeWorkers(hh.home, clock.now(), { trip: { state: 'live', pane_pid: myPgid() } })
    writeNonce(hh.home, 'trip')
    const w = await startWorker(hh.home, hh.relay.httpUrl)
    const res = await w.callTool('card', {
      thread_id: 'trip',
      kind: 'decision',
      title: 'Book the hotel',
      primary_label: 'Book',
      kill_label: 'Kill it',
      risk: 'low',
      origin: 'chat',
      destination: [],
    })
    expect(res.isError, res.content[0]?.text).toBeFalsy()
    const created = await hh.relay.expectFrame('card.create', (f) => f.card.thread_id === 'trip', {
      direction: 'from_bridge',
    })
    const sentToMain: unknown[] = []
    const channel = { open: false }
    hh.bridge.setEmit(async (n) => {
      if (!channel.open) throw new Error('channel closed')
      sentToMain.push(n)
    })
    await hh.app.resolveCard(
      created.card,
      action,
      created.card.payload_hash,
      action === 'revise' ? { note: 'Make it cheaper' } : {},
    )
    await waitTicking(clock, () => existsSync(join(hh.home, 'workers', 'trip', 'wake')))
    const id = created.card.id
    const notices = () =>
      hh.relay.frames
        .filter((r) => r.direction === 'from_bridge' && r.frame.type === 'reply')
        .map((r) => (r.frame as { message: { author: string; text?: string } }).message)
        .filter((m) => m.author === 'system')
        .map((m) => m.text ?? '')
    const failedUpdates = () =>
      hh.relay.frames.filter(
        (r) =>
          r.direction === 'from_bridge' &&
          r.frame.type === 'card.update' &&
          (r.frame as { card_id: string; state: string }).card_id === id &&
          (r.frame as { state: string }).state === 'failed',
      )
    return { hh, id, sentToMain, channel, notices, failedUpdates }
  }

  test(
    'a worker never claims the approval: the owner is offered Main; if main cannot be told when they tap it, the card ends failed, the owner is told, nothing is sent later',
    async () => {
      const clock = fakeClock(new Date().toISOString())
      const t = await heldTap('primary', clock)
      await pastClaimDeadline(clock, CLAIM_DEADLINE_MS + 1_000)
      await gotOffer(t.hh, clock)
      expect(t.failedUpdates()).toHaveLength(0) // nothing is decided for the owner at the deadline
      expect(t.sentToMain).toHaveLength(0)
      await tapOffer(t.hh) // Have Main take it, while main's channel is closed
      await waitTicking(clock, () => t.failedUpdates().length > 0)
      const upd = await t.hh.relay.expectFrame('card.update', (f) => f.card_id === t.id && f.state === 'failed', {
        direction: 'from_bridge',
      })
      expect(upd.result).toMatchObject({ ok: false, ran: false })
      await waitTicking(clock, () => t.notices().some((x) => x.includes('Book the hotel')), 15_000)
      expect(t.hh.bridge.ctx.ledger.get(t.id)?.state).toBe('failed')
      t.channel.open = true // the channel mends: the decision must not be sent now
      await pastClaimDeadline(clock, CLAIM_DEADLINE_MS)
      expect(t.sentToMain).toHaveLength(0)
    },
    t(60_000),
  )

  for (const [action, said] of [
    ['kill', "Your Kill didn't reach your agent. Nothing was running."],
    ['revise', "Your request for changes didn't reach your agent. Nothing was running."],
  ] as const)
    test(
      `a ${action} held for a worker is offered to the owner at the deadline; when main cannot be told at their tap, the owner is told, and it is not sent later`,
      async () => {
        const clock = fakeClock(new Date().toISOString())
        const t = await heldTap(action, clock)
        await pastClaimDeadline(clock, CLAIM_DEADLINE_MS + 1_000)
        await gotOffer(t.hh, clock)
        expect(t.notices().includes(said)).toBe(false) // not told "didn't reach" before the owner has chosen
        expect(t.sentToMain).toHaveLength(0)
        await tapOffer(t.hh) // Have Main take it, while main's channel is closed
        // ticking: a connection that dropped during the clock jump comes back on this clock, and only then does the tap arrive
        await waitTicking(clock, () => t.notices().includes(said), 15_000)
        expect(t.hh.bridge.ctx.ledger.get(t.id)?.state).toBe('done') // nothing was running: not a failure
        expect(t.failedUpdates()).toHaveLength(0)
        t.channel.open = true
        await pastClaimDeadline(clock, CLAIM_DEADLINE_MS)
        expect(t.sentToMain).toHaveLength(0)
      },
      t(60_000),
    )

  for (const action of ['primary', 'kill'] as const)
    test(
      `a ${action} still held when the thread's own session is switched off, and main cannot be told: the owner hears it`,
      async () => {
        const clock = fakeClock(new Date().toISOString())
        const t = await heldTap(action, clock)
        t.hh.bridge.ctx.config.update((c) => ({ ...c, dedicated: DedicatedConfig.parse({ enabled: false }) }))
        t.hh.bridge.optionCTick()
        await gotOffer(t.hh) // a switched-off thread: the owner is offered Main (or Drop it) instead
        expect(t.sentToMain).toHaveLength(0)
        await tapOffer(t.hh) // Have Main take it, while main's channel is closed
        await waitTicking(clock, () => t.notices().length > 0 || t.failedUpdates().length > 0)
        if (action === 'primary') {
          const upd = await t.hh.relay.expectFrame('card.update', (f) => f.card_id === t.id && f.state === 'failed', {
            direction: 'from_bridge',
          })
          expect(upd.result).toMatchObject({ ok: false, ran: false })
        } else await waitFor(() => t.notices().some((x) => x.includes("Kill didn't reach")), 5000, 'the owner notice')
        expect(t.sentToMain).toHaveLength(0)
      },
      t(30_000),
    )
})

describe('OC1: thread.session.control and workers.status', () => {
  test('park writes a park wake and records an ok result; a shared thread is refused', async () => {
    const hh = await hub()
    writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
    const f = await hh.app.sendThreadSessionControl('trip', 'park')
    const res = await hh.relay.expectFrame('session.control.result', (x) => x.control_id === f.control_id, {
      direction: 'from_bridge',
    })
    expect(res.ok).toBe(true)
    const wake = WakeFile.parse(JSON.parse(readFileSync(join(hh.home, 'workers', 'trip', 'control'), 'utf8')))
    expect(wake).toMatchObject({ action: 'park', reason: 'control', message_ids: [] })
    expect(existsSync(join(hh.home, 'workers', 'trip', 'wake'))).toBe(false) // a control never writes a wake
    const g = await hh.app.sendThreadSessionControl('shared_one', 'restart')
    const no = await hh.relay.expectFrame('session.control.result', (x) => x.control_id === g.control_id, {
      direction: 'from_bridge',
    })
    expect(no).toMatchObject({ ok: false, code: 'worker_unavailable' })
  })

  test('a second restart from the phone inside the reader’s gap is refused up front (rate_limited), never "Restarting…"', async () => {
    const hh = await hub()
    writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
    const result = async (action: 'restart' | 'fresh') => {
      const f = await hh.app.sendThreadSessionControl('trip', action)
      return hh.relay.expectFrame('session.control.result', (x) => x.control_id === f.control_id, {
        direction: 'from_bridge',
      })
    }
    expect((await result('restart')).ok).toBe(true)
    const first = readFileSync(join(hh.home, 'workers', 'trip', 'control'), 'utf8')
    const again = await result('restart')
    expect(again).toMatchObject({ ok: false, code: 'rate_limited' })
    expect(JSON.stringify(again)).toContain(wakeLimitText('restart'))
    expect(JSON.stringify(again)).not.toContain('Restarting')
    // the first wake still waits; nothing written over it
    expect(readFileSync(join(hh.home, 'workers', 'trip', 'control'), 'utf8')).toBe(first)
  })

  test('a fresh start from the phone while the session is in a turn is refused up front in the reader’s words, no wake', async () => {
    const hh = await hub()
    const wake = join(hh.home, 'workers', 'trip', 'control')
    const result = async () => {
      const f = await hh.app.sendThreadSessionControl('trip', 'fresh')
      return hh.relay.expectFrame('session.control.result', (x) => x.control_id === f.control_id, {
        direction: 'from_bridge',
      })
    }
    writeWorkers(hh.home, Date.now(), { trip: { state: 'busy', pane_pid: myPgid() } })
    const no = await result()
    expect(no).toMatchObject({ ok: false, code: 'worker_unavailable', text: WAKE_NOTICE.busy })
    expect(existsSync(wake)).toBe(false)
    // between turns it goes through as before
    writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
    expect(await result()).toMatchObject({
      ok: true,
      text: 'Starting a fresh conversation for this thread. The old one is kept on the Mac.',
    })
    expect(WakeFile.parse(JSON.parse(readFileSync(wake, 'utf8'))).action).toBe('fresh')
  })

  test('workers.status goes out with the dedicated threads and their state', async () => {
    const hh = await hub()
    writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() }, garden: { state: 'parked' } })
    hh.bridge.optionCTick()
    const f = await hh.relay.expectFrame('workers.status', (x) => x.status.threads.length === 2, {
      direction: 'from_bridge',
    })
    expect(f.status).toMatchObject({ supported: true, supervisor_online: true, governor: { state: 'unknown' } })
    expect(f.status.threads.map((t) => [t.thread_id, t.state])).toEqual([
      ['trip', 'live'],
      ['garden', 'parked'],
    ])
  })
})

describe('OC1: workers.status carries the status line', () => {
  test('waiting on the owner, a turn running, why it stopped, recent crash restarts; the failure detail stays here', async () => {
    const hh = await hub()
    const now = Date.now()
    const ago = (m: number) => new Date(now - m * 60_000).toISOString()
    writeWorkers(hh.home, now, {
      trip: {
        state: 'live',
        pane_pid: myPgid(),
        extra: {
          started_at: ago(90),
          turn_started_at: ago(25),
          needs_you: { kind: 'usage limit', since: ago(10), resets_at: '2026-11-14T00:00:00.000Z' },
          restarts: [ago(200), ago(40), ago(5)],
        },
      },
      garden: {
        state: 'failed',
        error: { code: 'start_failed', detail: 'exited at once in /Users/alex/secret', at: ago(3) },
        extra: { stopped_why: 'crash' },
      },
    })
    hh.bridge.optionCTick()
    const f = await hh.relay.expectFrame('workers.status', (x) => x.status.threads.length === 2, {
      direction: 'from_bridge',
    })
    const [trip, garden] = f.status.threads
    expect(trip).toMatchObject({
      thread_id: 'trip',
      started_at: ago(90),
      turn_started_at: ago(25),
      restarts_1h: 2,
      needs_you: { kind: 'usage limit', since: ago(10), resets_at: '2026-11-14T00:00:00.000Z' },
    })
    expect(trip?.needs_you?.step).toContain('Esc')
    expect(garden).toMatchObject({
      thread_id: 'garden',
      state: 'failed',
      error: 'start_failed',
      error_at: ago(3),
      stopped_why: 'crash',
    })
    expect(JSON.stringify(f.status)).not.toContain('secret') // the failure's detail never leaves the Mac
  })

  test('a known needs_you kind goes as it is; any other (a screen title, which can name a file) reads "a prompt"', async () => {
    const hh = await hub()
    const now = Date.now()
    const since = new Date(now - 60_000).toISOString()
    writeWorkers(hh.home, now, {
      trip: { state: 'live', pane_pid: myPgid(), extra: { needs_you: { kind: 'trust this folder', since } } },
      garden: {
        state: 'live',
        pane_pid: myPgid(),
        extra: { needs_you: { kind: 'Replace /Users/alex/notes.md?', since } },
      },
    })
    hh.bridge.optionCTick()
    const f = await hh.relay.expectFrame('workers.status', (x) => x.status.threads.length === 2, {
      direction: 'from_bridge',
    })
    expect(f.status.threads[0]?.needs_you).toEqual({ kind: 'trust this folder', since })
    expect(f.status.threads[1]?.needs_you).toEqual({ kind: 'a prompt', since })
    expect(JSON.stringify(f.status)).not.toContain('notes.md')
  })
})

describe("OC1: workers.status carries Main's own wait", () => {
  const writeCheck = (home: string, atMs: number, needs_you?: unknown) =>
    writeFileSync(
      join(home, 'main-restart-check.json'),
      JSON.stringify({
        v: 1,
        at: new Date(atMs).toISOString(),
        will_return: false,
        reasons: [],
        ...(needs_you ? { needs_you } : {}),
      }),
    )

  test('worker status reports the inherited runtime even before the first start', async () => {
    const hh = await hub()
    for (const on of [true, false]) {
      Object.defineProperty(hh.bridge.ctx.config, 'sdkDefault', { value: on, configurable: true })
      hh.bridge.optionCTick()
      const frame = await hh.relay.expectFrame(
        'workers.status',
        (f) => f.status.threads.some((t) => t.thread_id === 'trip' && t.runtime === (on ? 'sdk' : 'cli')),
        { direction: 'from_bridge' },
      )
      expect(frame.status.threads.find((t) => t.thread_id === 'trip')?.state).toBe('off')
    }
  })

  test('a fresh main-restart-check.json with needs_you: main_needs_you, known kinds only; stale or none: nothing', async () => {
    const hh = await hub()
    const now = Date.now()
    const since = new Date(now - 15 * 60_000).toISOString()
    writeWorkers(hh.home, now, { trip: { state: 'parked' } })
    writeCheck(hh.home, now, { kind: 'bypass permissions', since })
    hh.bridge.optionCTick()
    const f = await hh.relay.expectFrame('workers.status', (x) => x.status.main_needs_you !== undefined, {
      direction: 'from_bridge',
    })
    expect(f.status.main_needs_you).toEqual({ kind: 'bypass permissions', since })
    writeCheck(hh.home, now, { kind: 'Replace /Users/alex/notes.md?', since })
    expect(hh.bridge.router?.status(null, { state: 'unknown' } as never, now).main_needs_you).toEqual({
      kind: 'a prompt',
      since,
    })
    writeCheck(hh.home, now - 10 * 60_000, { kind: 'sign in', since }) // the app stopped writing: an old wait is not now
    expect(hh.bridge.router?.status(null, { state: 'unknown' } as never, now).main_needs_you).toBeUndefined()
    writeCheck(hh.home, now)
    expect(hh.bridge.router?.status(null, { state: 'unknown' } as never, now).main_needs_you).toBeUndefined()
  })
})

describe('OC1: after a thread session is switched off', () => {
  const off = (hh: Harness) =>
    hh.bridge.ctx.config.update((c) => ({ ...c, dedicated: DedicatedConfig.parse({ enabled: false }) }))

  test('the hub itself refuses an old worker frame, but a card it raised can still report its result', async () => {
    const hh = await hub()
    writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
    hh.bridge.router?.store.setCardRaiser('c_01JBF3V7Q8K2M4N6P8R0S2T401', 'trip', Date.now())
    off(hh)
    const at = new Date().toISOString()
    const status = { v: 1, type: 'status', id: newUlid(), ts: at, thread_id: 'trip', state: 'working', since: at }
    expect(await hh.bridge.hub?.onOut('trip', status)).toMatchObject({ ok: false, code: 'worker_unavailable' })
    const update = cardUpdateFrame(Date.now(), {
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T401',
      state: 'done',
      result: { ok: true, text: 'done', at },
    })
    expect(await hh.bridge.hub?.onOut('trip', update)).toMatchObject({ ok: true })
  })

  test(
    'a message still waiting is parked at the next tick, once, and offered to the owner (Have Main take it or Drop it)',
    async () => {
      const hh = await hub()
      writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
      await hh.app.sendMessage('trip', 'Find a hotel')
      await waitFor(() => existsSync(join(hh.home, 'workers', 'trip', 'wake')))
      expect(hh.notes).toHaveLength(0)
      off(hh)
      hh.bridge.optionCTick()
      await gotOffer(hh)
      expect(hh.notes).toHaveLength(0)
      expect(offerCards(hh)).toHaveLength(1)
      hh.bridge.optionCTick()
      await sleep(50)
      expect(hh.notes).toHaveLength(0)
      expect(offerCards(hh)).toHaveLength(1) // not a second card
    },
    t(30_000),
  )
})

describe('OC1: card ownership', () => {
  test('a card.create over the hub for a card the worker did not mint is refused, in its own thread too', async () => {
    const hh = await hub()
    const made = await hh.bridge.callTool('card', {
      thread_id: 'trip',
      kind: 'decision',
      title: 'Main raised this',
      primary_label: 'Go',
      kill_label: 'Kill it',
      risk: 'low',
      origin: 'chat',
      destination: [],
    })
    expect(made.isError, made.content[0]?.text).toBeFalsy()
    const created = await hh.relay.expectFrame('card.create', (f) => f.card.thread_id === 'trip', {
      direction: 'from_bridge',
    })
    expect(await hh.bridge.hub?.onOut('trip', created as never)).toMatchObject({ ok: false, code: 'not_owner' })
    expect(hh.bridge.router?.store.cardRaiser(created.card.id)).toBeUndefined()
    // first writer wins: a raiser row can't move
    expect(hh.bridge.router?.store.setCardRaiser(created.card.id, 'trip', Date.now())).toBe(true)
    expect(hh.bridge.router?.store.setCardRaiser(created.card.id, 'garden', Date.now())).toBe(false)
    expect(hh.bridge.router?.store.cardRaiser(created.card.id)).toBe('trip')
  })

  test('set_status reports a refusal when the connected thread switches to shared', async () => {
    const hh = await hub()
    writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
    writeNonce(hh.home, 'trip')
    const w = await startWorker(hh.home, hh.relay.httpUrl)
    const server = hh.bridge.hub!
    const onOut = server.onOut.bind(server)
    let refusal: unknown
    server.onOut = async (thread, frame) => {
      hh.bridge.ctx.config.update((c) => ({ ...c, dedicated: DedicatedConfig.parse({ enabled: false }) }))
      const result = await onOut(thread, frame)
      refusal = result
      return result
    }
    const r = await w.callTool('set_status', { thread_id: 'trip', state: 'working' })
    expect(refusal).toMatchObject({ ok: false, code: 'worker_unavailable' })
    expect(hh.relay.frames.filter((f) => f.raw.type === 'status' && f.raw.thread_id === 'trip')).toHaveLength(0)
    expect(r.content[0]?.text).not.toBe('status working')
    expect(r.content[0]?.text).toContain('not sent')
    expect(r.isError).toBe(true)
  })
})
