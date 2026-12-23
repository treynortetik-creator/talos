// The two signed sign-in reads (src/mcp-signin-reads.ts): Main's host is played by the test (it answers the request file the bridge writes),
// the card is the system row the bridge posts. The signed frame's own check is the bridge's usual one (inbound.ts), tried at the end.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Frame, MCP_PASTED_TOO_LONG, MCP_PASTED_WIRE_MAX, newUlid } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { answerMcpSignIn } from '../src/mcp-signin-reads.ts'
import { askMainCommand, MAIN_SIGNIN_WAIT_MS } from '../src/session/sdk-main-command.ts'
import { sleep, startHarness } from './helpers.ts'

const CODE = 'c0de-SECRET-9f2a'
const PAGE = 'https://auth.example.com/authorize?client_id=x&state=st4te-SECRET'
const CALLBACK = `http://localhost:3118/callback?code=${CODE}&state=s`
const homes: string[] = []
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})

function rig(host: (text: string) => Record<string, unknown> | null, mainSdk = true, delayMs = 0) {
  const home = mkdtempSync(join(tmpdir(), 'talos-mcpsi-'))
  homes.push(home)
  mkdirSync(join(home, 'run'), { recursive: true })
  writeFileSync(
    join(home, 'run/main-sdk-live'),
    JSON.stringify({ session: 'main-sdk', at: Date.now(), epoch: '11111111-2222-3333-4444-555555555555', busy: false }),
  )
  const asked: string[] = []
  const rows: { text?: string; actions?: unknown }[] = []
  const logs: string[] = []
  let at = Date.now()
  let pending: { id: string; text: string; since: number } | undefined
  const req = join(home, 'run', 'main-command')
  const ctx = {
    paths: { home },
    env: { mainSdk },
    clock: {
      now: () => at,
      clearTimeout() {},
      setTimeout: (fn: () => void) => {
        if (existsSync(req) && !pending) {
          const r = JSON.parse(readFileSync(req, 'utf8')) as { id: string; text: string }
          pending = { id: r.id, text: r.text, since: at }
          asked.push(r.text)
          unlinkSync(req) // the host took it
        }
        // the host answers once its own delay has passed on the fake clock: a long jump, never a real wait
        if (pending && at - pending.since >= delayMs) {
          const a = host(pending.text)
          if (a) writeFileSync(join(home, 'run', 'main-command-answer'), JSON.stringify({ id: pending.id, ...a }))
          pending = undefined
        }
        at += 250
        queueMicrotask(fn)
      },
    },
    log: {
      debug: (...a: unknown[]) => void logs.push(JSON.stringify(a)),
      info: (...a: unknown[]) => void logs.push(JSON.stringify(a)),
      warn: (...a: unknown[]) => void logs.push(JSON.stringify(a)),
      error: (...a: unknown[]) => void logs.push(JSON.stringify(a)),
      security: (...a: unknown[]) => void logs.push(JSON.stringify(a)),
    },
    config: { config: { default_thread: 'general' }, thread: (id: string) => ({ id, name: id }) },
    schedules: undefined,
    store: {
      addMessage: (m: { text?: string; actions?: unknown }) => void rows.push(m),
      outboxGet: () => undefined,
      deleteMessage() {},
    },
    transport: { sendDurable: async () => undefined },
  } as never
  const start = (server = 'docs') =>
    answerMcpSignIn(ctx, { ...mkFrame('mcp_sign_in_start'), request_id: newUlid(), server } as never)
  const complete = (server = 'docs', pasted?: string) =>
    answerMcpSignIn(ctx, {
      ...mkFrame('mcp_sign_in_complete'),
      request_id: newUlid(),
      server,
      ...(pasted ? { pasted } : {}),
    } as never)
  return { asked, rows, logs, start, complete, home }
}

const hostOk = (text: string) =>
  text.includes('signin-done')
    ? { ok: true, text: 'Signed in to docs.', status: 'connected' }
    : { ok: true, text: 'card', url: PAGE }

describe('an answer that lands as the bridge gives up (R1-1)', () => {
  test('is removed, so no page address is left in a file nobody is waiting on', async () => {
    const home = mkdtempSync(join(tmpdir(), 'talos-mcpsi-'))
    homes.push(home)
    mkdirSync(join(home, 'run'), { recursive: true })
    writeFileSync(
      join(home, 'run/main-sdk-live'),
      JSON.stringify({
        session: 'main-sdk',
        at: 1_000_000,
        epoch: '11111111-2222-3333-4444-555555555555',
        busy: false,
      }),
    )
    let at = 1_000_000
    let deadline = Number.POSITIVE_INFINITY
    let id = ''
    let late = false
    const ctx = {
      paths: { home },
      clock: {
        // the deadline check is the last thing the loop does after its read: the host's answer lands just before it
        now: () => {
          if (id === '' && existsSync(join(home, 'run', 'main-command'))) {
            id = (JSON.parse(readFileSync(join(home, 'run', 'main-command'), 'utf8')) as { id: string }).id
            deadline = at + 1_000
          }
          if (id !== '' && at >= deadline && !late) {
            late = true
            writeFileSync(
              join(home, 'run', 'main-command-answer'),
              JSON.stringify({ id, ok: true, text: 'late', url: PAGE }),
            )
          }
          return at
        },
        setTimeout: (fn: () => void) => {
          at += 250
          queueMicrotask(fn)
        },
        clearTimeout() {},
      },
    } as never
    const a = await askMainCommand(ctx, '/mcp signin docs', { waitMs: 1_000 })
    expect(late).toBe(true)
    expect(a.ok).toBe(false)
    expect(existsSync(join(home, 'run', 'main-command-answer'))).toBe(false)
    expect(existsSync(join(home, 'run', 'main-command'))).toBe(false)
  })
})

describe('mcp_sign_in_start / mcp_sign_in_complete', () => {
  test('start answers the page address in its reply, posts no row, and keeps no card or address of its own (R1-4)', async () => {
    const r = rig(hostOk)
    const a = (await r.start()) as unknown as { ok: boolean; type: string; url?: string }
    expect(a).toMatchObject({ type: 'mcp_sign_in_started', ok: true, url: PAGE })
    expect(r.rows).toHaveLength(0)
    expect(r.logs.join('\n')).not.toContain('st4te-SECRET')
    expect(r.asked).toEqual(['/mcp signin docs'])
  })

  test('start for a server that is already connected is answered without a page, and asks the host once', async () => {
    const r = rig(() => ({ ok: true, text: 'docs is already signed in.', status: 'connected' }))
    const a = (await r.start()) as unknown as { ok: boolean; url?: string; why?: string }
    expect(a.ok).toBe(true)
    expect(a.url).toBeUndefined()
    expect(a.why).toContain('already signed in')
    expect(r.asked).toHaveLength(1)
  })

  test('complete with a pasted localhost address asks the host once and ends connected', async () => {
    const r = rig(hostOk)
    await r.start()
    const c = (await r.complete('docs', CALLBACK)) as unknown as { ok: boolean; status: string }
    expect(c).toMatchObject({ ok: true, status: 'connected' })
    expect(r.asked[1]).toBe(`/mcp signin-done docs ${CALLBACK}`)
    expect(r.rows).toHaveLength(0)
  })

  test('complete with an 843-character callback (Microsoft-length code) reaches the host whole', async () => {
    const r = rig(hostOk)
    await r.start()
    const long = `http://localhost:3118/callback?code=1.AXEA${'x'.repeat(750)}&state=s`
    const c = (await r.complete('docs', long)) as unknown as { ok: boolean; why?: string }
    expect(c.why).toBeUndefined()
    expect(c.ok).toBe(true)
    expect(r.asked[1]).toBe(`/mcp signin-done docs ${long}`)
  })

  test('the request and the answer sit in files under run/, which no session may read (R1-1)', async () => {
    const r = rig(hostOk)
    await r.start()
    expect(existsSync(join(r.home, 'sdk-host-requests', '.main-command'))).toBe(false)
    expect(existsSync(join(r.home, 'sdk-host-requests', '.main-command-answer'))).toBe(false)
    expect(r.asked).toEqual(['/mcp signin docs']) // the rig took the request from run/main-command, the only place the bridge writes it
    expect(existsSync(join(r.home, 'run', 'main-command-answer'))).toBe(false) // taken by the asker, not left behind
  })

  test('a host that answers after the sign-in wait is told no, and its late answer is removed (R1-1)', async () => {
    const r = rig(hostOk, true, MAIN_SIGNIN_WAIT_MS + 5_000)
    const a = (await r.start()) as unknown as { ok: boolean; url?: string }
    expect(a.ok).toBe(false)
    expect(a.url).toBeUndefined()
    expect(existsSync(join(r.home, 'run', 'main-command-answer'))).toBe(false)
    expect(existsSync(join(r.home, 'run', 'main-command'))).toBe(false)
  })

  test('an address with no http:// that passes the limit once it is added never reaches the host', async () => {
    const r = rig(hostOk)
    await r.start()
    const head = 'localhost:3118/callback?state=s&code='
    const c = await r.complete('docs', head + 'x'.repeat(MCP_PASTED_WIRE_MAX - head.length))
    expect(c).toMatchObject({ ok: false, why: MCP_PASTED_TOO_LONG })
    expect(r.asked).toHaveLength(1) // the start alone
  })

  test('refused: a pasted non-URL, a foreign host and an unknown server never reach the host with the address', async () => {
    const r = rig((t) =>
      t.includes('nope') ? { ok: false, text: 'The session has no MCP server called nope.' } : hostOk(t),
    )
    for (const pasted of ['nonsense', `https://evil.example.net/cb?code=${CODE}`]) {
      const c = (await r.complete('docs', pasted)) as unknown as { ok: boolean }
      expect(c.ok).toBe(false)
    }
    expect(r.asked).toEqual([])
    const u = (await r.start('nope')) as unknown as { ok: boolean; why: string }
    expect(u).toMatchObject({ ok: false, why: 'The session has no MCP server called nope.' })
    expect(r.rows).toHaveLength(0)
    expect(((await r.start('bad name')) as unknown as { ok: boolean }).ok).toBe(false)
    expect(r.asked).toEqual(['/mcp signin nope'])
  })

  test('when Main is not on the SDK nothing is asked and nothing is posted', async () => {
    const r = rig(hostOk, false)
    expect(((await r.start()) as unknown as { ok: boolean }).ok).toBe(false)
    expect(r.asked).toEqual([])
    expect(r.rows).toHaveLength(0)
  })

  test('no log line and no answer frame holds the page address or the pasted code', async () => {
    const r = rig(hostOk)
    const frames = [
      await r.start(),
      await r.complete('docs', CALLBACK),
      await r.complete('docs', `https://evil.example.net/?code=${CODE}`),
    ]
    // the page address is in the reply to the signed start, and nowhere else: not in the other answers, not in a log line
    expect(JSON.stringify(frames[0])).toContain('authorize?')
    const seen = JSON.stringify(frames.slice(1)) + r.logs.join('\n')
    for (const secret of [CODE, 'st4te-SECRET', 'authorize?']) expect(seen).not.toContain(secret)
  })

  test('a frame whose signature is bad gets sig_invalid, and the host is never asked', async () => {
    const h = await startHarness()
    try {
      const f = {
        ...mkFrame('mcp_sign_in_start'),
        request_id: newUlid(),
        server: 'docs',
        device_id: h.app.device.deviceId,
        osig: 'A'.repeat(86),
      }
      h.relay.sendToBridge(f as never, { durable: false })
      await sleep(t(200))
      const out = h.relay.frames.filter((x) => x.direction === 'from_bridge')
      expect(out.find((x) => x.raw.type === 'error' && x.raw.ref === f.id)?.raw.code).toBe('sig_invalid')
      expect(out.filter((x) => x.raw.type === 'mcp_sign_in_started')).toHaveLength(0)
    } finally {
      await h.stop()
    }
  })

  test('a signed start from the paired device is answered (Main is not on the SDK in the harness: said in words)', async () => {
    const h = await startHarness()
    try {
      const id = newUlid()
      h.app.send(await h.app.sign({ ...mkFrame('mcp_sign_in_start'), request_id: id, server: 'docs' } as never))
      const f = (await h.app.expectFrame('mcp_sign_in_started', (x) => x.request_id === id, {
        answerTo: id,
        direction: 'in',
      })) as Frame & { ok: boolean }
      expect(f.ok).toBe(false)
    } finally {
      await h.stop()
    }
  })
})
