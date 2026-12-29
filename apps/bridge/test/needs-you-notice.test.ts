// The kit's Notification hook tells the hub a session waits on the owner in a way that has no card (an elicitation dialog): the hub
// posts ONE fixed sentence with an Open terminal action, at most one per kind per thread per ten minutes, and NEVER forwards the notification's own
// text. Real hub and bridge, the real hook (python3) against the real hub socket. No real claude.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import type { MessageT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { eventually, type Harness, startHarness } from './helpers.ts'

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
const stdin = JSON.stringify({
  session_id: 's1',
  transcript_path: '/nonexistent/t.jsonl',
  cwd: '/srv/proj',
  hook_event_name: 'Notification',
  message: `${MARK} Claude is waiting for your input`,
  notification_type: 'elicitation_dialog',
})
const runHook = async (x: Harness) => {
  const proc = Bun.spawn(['python3', KIT], {
    env: { PATH: process.env.PATH ?? '', HOME: '/nonexistent', TALOS_APP_HOME: x.home },
    stdin: new Blob([stdin]),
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
  test('an elicitation opens Main without forwarding private notification text', async () => {
    const x = await start()
    const r = await runHook(x)
    expect(r).toMatchObject({ code: 0, out: '' })
    await eventually(() => expect(noticesIn(x, general(x))).toHaveLength(1))
    const n = noticesIn(x, general(x))[0] as MessageT
    expect(n.actions).toEqual([{ kind: 'open_terminal', thread: 'main' }])
    expect(everything(x)).not.toContain(MARK)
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
    expect(noticesIn(x, 'trip')).toHaveLength(0)
  })

  test('a thread notice opens its own terminal', async () => {
    const x = await start()
    const told = await x.bridge.ctx.needsYou?.tell('ask', 'trip')
    expect(told).toBe('told')
    const n = noticesIn(x, 'trip')[0] as MessageT
    expect(n.actions).toEqual([{ kind: 'open_terminal', thread: 'trip' }])
  })
})
