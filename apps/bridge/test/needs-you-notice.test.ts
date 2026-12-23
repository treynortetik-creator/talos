// The kit's Notification hook tells the hub a session waits on the owner in a way that has no card (an elicitation dialog): the hub
// posts ONE fixed sentence with an Open terminal action, at most one per kind per thread per ten minutes, and NEVER forwards the notification's own
// text. Real hub and bridge, the real hook (python3) against the real hub socket. No real claude.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import type { MessageT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { NEEDS_YOU_NOTICE } from '../src/permission/needs-you-words.ts'
import { eventually, type Harness, sleep, startHarness } from './helpers.ts'

setDefaultTimeout(t(30_000))

const KIT = join(import.meta.dir, '..', '..', '..', 'kit', 'hooks', 'notification-relay.py')
let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

async function start() {
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      permission_relay: true,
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
    })) as never,
  })
  writeFileSync(join(h.home, 'bridge.pid'), JSON.stringify({ pid: process.pid, started_at: '', instance: 'test' }), {
    mode: 0o600,
  })
  return h
}

const MARK = 'zq-notification-text-9f3'
const stdin = (type: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    session_id: 's1',
    transcript_path: '/nonexistent/t.jsonl',
    cwd: '/srv/proj',
    hook_event_name: 'Notification',
    message: `${MARK} Claude is waiting for your input`,
    notification_type: type,
    ...over,
  })
const runHook = async (
  x: Harness,
  type: string,
  env: Record<string, string> = {},
  over: Record<string, unknown> = {},
  home = x.home,
) => {
  const proc = Bun.spawn(['python3', KIT], {
    env: { PATH: process.env.PATH ?? '', HOME: '/nonexistent', TALOS_APP_HOME: home, ...env },
    stdin: new Blob([stdin(type, over)]),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const code = await proc.exited
  return { code, out: await new Response(proc.stdout).text(), err: await new Response(proc.stderr).text() }
}

const general = (x: Harness): string => x.bridge.ctx.config.config.default_thread
const noticesIn = (x: Harness, thread: string): MessageT[] =>
  x.bridge.ctx.store.page({ thread_id: thread, limit: 50 }).messages.filter((m) => m.author === 'system')
const everything = (x: Harness) =>
  JSON.stringify(x.relay.frames.map((f) => f.raw)) + JSON.stringify(noticesIn(x, general(x)))

describe('the Notification hook through the hub', () => {
  test('retries a waiting notice after the outbox recovers', async () => {
    const x = await start()
    const { store, needsYou } = x.bridge.ctx
    const add = store.outboxAdd.bind(store)
    let failures = 0
    let first: string | undefined
    try {
      store.outboxAdd = ((...args: Parameters<typeof add>) => {
        if (args[1] !== 'reply') return add(...args)
        failures++
        throw new Error('disk full')
      }) as typeof store.outboxAdd
      first = await needsYou!.tell('ask', 'trip')
    } finally {
      store.outboxAdd = add
    }
    const retry = await needsYou!.tell('ask', 'trip')
    expect(failures).toBe(1)
    const notices = x.relay.frames.filter(
      ({ direction, frame }) =>
        direction === 'from_bridge' && frame.type === 'reply' && frame.message.text === NEEDS_YOU_NOTICE.ask('Trip'),
    )
    expect([first, retry, notices.length]).toEqual(['failed', 'told', 1])
  })

  test('an elicitation dialog in Main: ONE fixed sentence in the main thread with an Open terminal action; nothing of the notification’s own text goes anywhere', async () => {
    const x = await start()
    const r = await runHook(x, 'elicitation_dialog')
    expect(r).toMatchObject({ code: 0, out: '' })
    await eventually(() => expect(noticesIn(x, general(x))).toHaveLength(1))
    const n = noticesIn(x, general(x))[0] as MessageT
    expect(n.text).toBe(NEEDS_YOU_NOTICE.askMain)
    expect(n.text).toBe('The main agent asked you something at its terminal.')
    expect(n.actions).toEqual([{ kind: 'open_terminal', thread: 'main' }])
    expect(everything(x)).not.toContain(MARK)
  })

  test('a second one within ten minutes is not told again; ten minutes later it is', async () => {
    const x = await start()
    await runHook(x, 'elicitation_dialog')
    await eventually(() => expect(noticesIn(x, general(x))).toHaveLength(1))
    await runHook(x, 'elicitation_dialog')
    await sleep(t(300)) // timing-ok: negative window: nothing more is posted
    expect(noticesIn(x, general(x))).toHaveLength(1)
    x.bridge.ctx.store.kvSet(`needs_notice:ask:${general(x)}`, String(Date.now() - 11 * 60_000))
    await runHook(x, 'elicitation_dialog')
    await eventually(() => expect(noticesIn(x, general(x))).toHaveLength(2))
  })

  test('an idle prompt (Claude Code sends it after every answered turn), a permission prompt, a sign-in notice or any other type: nothing', async () => {
    const x = await start()
    for (const type of ['idle_prompt', 'permission_prompt', 'auth_success', 'elicitation_complete', 'something_new'])
      expect(await runHook(x, type)).toMatchObject({ code: 0, out: '' })
    await sleep(t(300)) // timing-ok: negative window
    expect(noticesIn(x, general(x))).toHaveLength(0)
  })

  test('a thread session must prove itself: a thread named without the pid and nonce is refused, and nothing is posted', async () => {
    const x = await start()
    const sock = createConnection(join(x.home, 'run', 'hub.sock'))
    const lines: string[] = []
    sock.setEncoding('utf8')
    sock.on('data', (d: string) => lines.push(d))
    sock.on('connect', () =>
      sock.write(`${JSON.stringify({ t: 'notify', id: 'n_1', kind: 'ask', thread_id: 'trip' })}\n`),
    )
    await eventually(() => expect(lines.join('')).toContain('notify_result'))
    expect(lines.join('')).not.toContain('told')
    sock.destroy()
    await sleep(t(200)) // timing-ok: negative window
    expect(noticesIn(x, 'trip')).toHaveLength(0)
  })

  test('a thread session that proves itself gets its notice in ITS thread, naming it, with its own terminal as the action', async () => {
    const x = await start()
    const told = await x.bridge.ctx.needsYou?.tell('ask', 'trip')
    expect(told).toBe('told')
    const n = noticesIn(x, 'trip')[0] as MessageT
    expect(n.text).toBe(NEEDS_YOU_NOTICE.ask('Trip'))
    expect(n.text).toBe('Trip asked you something at its terminal.')
    expect(n.actions).toEqual([{ kind: 'open_terminal', thread: 'trip' }])
  })

  test('a bad notify line on a connection that is already something (a worker’s own link, an open permission request) changes nothing: it is not answered and the socket is not ended', async () => {
    const x = await start()
    const hub = x.bridge.hub as unknown as { onLine(c: unknown, line: string): Promise<void> }
    for (const owner of [{ thread: 'trip' }, { perm: new AbortController() }]) {
      const written: string[] = []
      let ended = false
      const conn = {
        ...owner,
        buf: '',
        sock: {
          destroyed: false,
          write: (s: string) => written.push(s),
          end: () => {
            ended = true
          },
        },
      }
      await hub.onLine(conn, JSON.stringify({ t: 'notify', id: 5, kind: 'nonsense' }))
      expect({ ended, written }).toEqual({ ended: false, written: [] })
    }
  })
})
