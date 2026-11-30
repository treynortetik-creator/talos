// R0754 step 1: only the live bridge loads the private key. Commit 1: status, doctor and the "relay turned away this key" hint
// need the key id or the public key only, so they read those two fields and never build the private key.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { runCli } from '../src/cli.ts'
import { callBridge } from '../src/cli-link.ts'
import { keyRefusedHint } from '../src/cli-main.ts'
import { loadEnv, paths } from '../src/config.ts'
import { loadKeyFile, newStoredKey, readKeyPublic } from '../src/keys.ts'
import { BridgeNotRunningError } from '../src/transport.ts'
import { type Harness, startHarness, tempHome } from './helpers.ts'

/** A bridge.key whose public half is right and whose private half cannot be imported: anything that builds the private key fails on it. */
async function homeWithUnimportableKey() {
  const home = join(tempHome(), 'app')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const k = await newStoredKey()
  writeFileSync(paths(home).bridgeKey, JSON.stringify({ ...k, pkcs8: 'AAAA' }), { mode: 0o600 })
  return { home, k }
}

function cliIO() {
  const out: string[] = []
  const err: string[] = []
  return {
    out,
    err,
    io: {
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      prompt: async () => 'n',
      sleep: async () => {},
      now: () => Date.UTC(2026, 10, 27, 12, 0, 0),
    },
  }
}

describe('reading only the public half of bridge.key', () => {
  test('status prints the key id without building the private key', async () => {
    const { home, k } = await homeWithUnimportableKey()
    const { out, io } = cliIO()
    await runCli(['status'], io, { TALOS_APP_HOME: home })
    expect(out.join('\n')).toContain(`bridge key id: ${k.key_id}`)
  })

  test('the refused-key hint names the public key without building the private key', async () => {
    const { home, k } = await homeWithUnimportableKey()
    const hint = await keyRefusedHint(loadEnv({ TALOS_APP_HOME: home }))
    expect(hint).toContain(`BRIDGE_PUBKEY=${k.public}`)
  })

  test('doctor shows the key id without building the private key', async () => {
    const { home, k } = await homeWithUnimportableKey()
    const { out, io } = cliIO()
    await runCli(['doctor'], io, { TALOS_APP_HOME: home }, { wsl: { isWsl: false } as never })
    const text = out.join('\n')
    expect(text).toContain(`id ${k.key_id}`)
    expect(readFileSync(paths(home).bridgeKey, 'utf8')).toContain('AAAA')
  })
})

// ---- commit 3: the commands ask the bridge --------------------------------------------------------------------------------

const NOT_RUNNING = "Talos isn't running on this computer, so nothing was sent. Start Talos and try again."
const TOKEN_ID = 'sh_01JBF3V7Q8K2M4N6P8R0S2T4V6'

/** A relay that counts every request it gets: with no bridge, a command must send it none. */
function countingRelay() {
  const seen: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      seen.push(`${req.method} ${new URL(req.url).pathname}`)
      if (new URL(req.url).pathname === '/healthz') return Response.json({ ok: true, version: 'test' })
      return new Response('{}', { status: 200 })
    },
  })
  return { seen, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) }
}

/** A stand-in bridge on hub.sock that answers every `cli` line with `answer(op, args)`, and keeps what it was asked. */
function standInBridge(home: string, answer: (op: string, args: Record<string, unknown>) => Record<string, unknown>) {
  const asked: { op: string; args: Record<string, unknown> }[] = []
  mkdirSync(join(home, 'run'), { recursive: true, mode: 0o700 })
  const server = createServer((s) => {
    let buf = ''
    s.setEncoding('utf8')
    s.on('data', (d: string) => {
      buf += d
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      const m = JSON.parse(buf.slice(0, nl)) as { id: string; op: string; args: Record<string, unknown> }
      asked.push({ op: m.op, args: m.args })
      s.end(`${JSON.stringify({ t: 'cli_result', id: m.id, ...answer(m.op, m.args) })}\n`)
    })
  })
  server.listen(paths(home).hubSock)
  return { asked, stop: () => new Promise<void>((r) => server.close(() => r())) }
}

async function commandHome(relayUrl: string) {
  const home = join(tempHome(), 'app')
  const env = { TALOS_APP_HOME: home, TALOS_APP_RELAY_URL: relayUrl }
  expect(await runCli(['init', '--relay-url', relayUrl], cliIO().io, { TALOS_APP_HOME: home })).toBe(0)
  // the private half cannot be imported from now on: a command that loads the key fails
  const k = JSON.parse(readFileSync(paths(home).bridgeKey, 'utf8'))
  writeFileSync(paths(home).bridgeKey, JSON.stringify({ ...k, pkcs8: 'AAAA' }), { mode: 0o600 })
  return { home, env }
}

describe('with no live bridge, a command says so and sends nothing', () => {
  const cases: { name: string; argv: string[] }[] = [
    { name: 'digest', argv: ['digest'] },
    { name: 'share revoke', argv: ['share', 'revoke', TOKEN_ID] },
    { name: 'peer list', argv: ['peer', 'list'] },
    { name: 'requeue-bug-report', argv: ['errors', 'requeue-bug-report', '01JBF3V7Q8K2M4N6P8R0S2T4V6'] },
  ]
  for (const c of cases) {
    test(`${c.name}`, async () => {
      const relay = countingRelay()
      try {
        const { env } = await commandHome(relay.url)
        const { out, err, io } = cliIO()
        const code = await runCli(c.argv, io, env)
        expect(`${out.join('\n')}\n${err.join('\n')}`).toContain(NOT_RUNNING)
        expect(code).not.toBe(0)
        expect(relay.seen).toEqual([])
      } finally {
        relay.stop()
      }
    })
  }

  test('devices revoke marks the device here, says the relay was not told, and sends nothing', async () => {
    const relay = countingRelay()
    try {
      const { home, env } = await commandHome(relay.url)
      const dev = 'd_aaaaaaaaaaaaaaaaaaaa'
      writeFileSync(
        paths(home).devicesJson,
        JSON.stringify({
          version: 1,
          devices: [
            { id: dev, name: 'phone', pubkey_jwk: {}, pinned_at: '2026-10-01T00:00:00.000Z' },
            { id: 'd_bbbbbbbbbbbbbbbbbbbb', name: 'other', pubkey_jwk: {}, pinned_at: '2026-10-01T00:00:00.000Z' },
          ],
        }),
        { mode: 0o600 },
      )
      const { out, err, io } = cliIO()
      expect(await runCli(['devices', 'revoke', dev], io, env)).toBe(1)
      expect(out.join('\n')).toContain('revoked')
      expect(err.join('\n')).toContain(
        "This device is marked removed here, but Talos isn't running, so the server hasn't been told yet. Start Talos and run this again to finish.",
      )
      expect(relay.seen).toEqual([])
    } finally {
      relay.stop()
    }
  })

  test('status says the relay check was skipped because the bridge is not running', async () => {
    const relay = countingRelay()
    try {
      const { env } = await commandHome(relay.url)
      const { out, io } = cliIO()
      await runCli(['status'], io, env)
      expect(out.join('\n')).toContain("unknown (Talos isn't running on this computer)")
      // only the unsigned /healthz may reach the relay
      expect(relay.seen.filter((l) => !l.endsWith('/healthz'))).toEqual([])
    } finally {
      relay.stop()
    }
  })
})

describe('with a live bridge, the command asks it and holds no key', () => {
  test('share revoke and digest are answered by the bridge; the private half of the key is never needed', async () => {
    const relay = countingRelay()
    const { home, env } = await commandHome(relay.url)
    const bridge = standInBridge(home, (op) =>
      op === 'share_revoke' ? { ok: true, data: { revoked: true } } : { ok: true, data: {} },
    )
    try {
      const { out, err, io } = cliIO()
      expect(await runCli(['share', 'revoke', TOKEN_ID], io, env)).toBe(0)
      expect(err).toEqual([])
      expect(out.join('\n')).toContain('revoked')
      expect(bridge.asked).toEqual([{ op: 'share_revoke', args: { id: TOKEN_ID } }])
      expect(relay.seen).toEqual([]) // the command called nobody: the bridge does the signing
    } finally {
      await bridge.stop()
      relay.stop()
    }
  })

  test("the relay's own refusal (a 401) still reaches the command as a 401, with the key hint", async () => {
    const relay = countingRelay()
    const { home, env } = await commandHome(relay.url)
    const bridge = standInBridge(home, () => ({
      ok: false,
      code: 'relay',
      message: 'digest fetch failed: 401',
      relay: { status: 401, message: 'digest fetch failed: 401' },
    }))
    try {
      const { err, io } = cliIO()
      expect(await runCli(['digest'], io, env)).not.toBe(0)
      expect(err.join('\n')).toContain('401')
    } finally {
      await bridge.stop()
      relay.stop()
    }
  })
})

// ---- commit 4: post and codex go through the bridge ---------------------------------------------------------------------

describe('post sends through the live bridge, and refuses with no bridge', () => {
  test('with no bridge: nothing is sent, nothing is kept, and the words are plain (the key is not even looked at)', async () => {
    const relay = countingRelay()
    try {
      const { env } = await commandHome(relay.url) // an unimportable key: a command that loads it fails with a key error
      const { out, err, io } = cliIO()
      expect(await runCli(['post', 'general', 'nightly report'], io, env)).toBe(1)
      const text = `${out.join('\n')}\n${err.join('\n')}`
      expect(text).toContain(NOT_RUNNING)
      expect(text).not.toMatch(/keyData|bridge key|pkcs8/i)
      expect(relay.seen).toEqual([])
    } finally {
      relay.stop()
    }
  })

  test('with the live bridge: the bridge sends it over its own socket, and this command made no signed HTTP call', async () => {
    h = await startHarness()
    const { out, io } = cliIO()
    expect(
      await runCli(['post', 'general', 'nightly', 'report', 'ready'], io, {
        TALOS_APP_HOME: h.home,
        TALOS_APP_RELAY_URL: h.relay.httpUrl,
      }),
    ).toBe(0)
    expect(out[0]).toMatch(/^sent \(id: m_/)
    const f = await h.relay.expectFrame('reply', (r) => r.message.text === 'nightly report ready', {
      direction: 'from_bridge',
    })
    expect(f.message.via).toBe('headless')
    expect(f.message.author).toBe('agent')
    expect(h.relay.http.filter((r) => r.path === '/bridge/post')).toEqual([])
  })

  test('an unknown thread is refused by the tool before anything is sent', async () => {
    h = await startHarness()
    const { out, err, io } = cliIO()
    expect(
      await runCli(['post', 'nope', 'x'], io, { TALOS_APP_HOME: h.home, TALOS_APP_RELAY_URL: h.relay.httpUrl }),
    ).toBe(1)
    expect(`${out.join('\n')}\n${err.join('\n')}`).toMatch(/unknown thread/i)
  })
})

describe('schedules notify (Chronos runs it, not an agent) still posts on its own', () => {
  test('it posts only the notice it was given, as the agent, in the default thread, and no key material reaches any output', async () => {
    h = await startHarness({ startBridge: false })
    const key = JSON.parse(readFileSync(paths(h.home).bridgeKey, 'utf8')) as { pkcs8: string }
    const { out, err, io } = cliIO()
    const code = await runCli(['schedules', 'notify', 'backup', 'finished'], io, {
      TALOS_APP_HOME: h.home,
      TALOS_APP_RELAY_URL: h.relay.httpUrl,
    })
    expect(code).toBe(0)
    const f = await h.relay.expectFrame('reply', (r) => r.message.text === 'backup finished', {
      direction: 'from_bridge',
    })
    expect(f.message).toMatchObject({
      author: 'agent',
      kind: 'text',
      text: 'backup finished',
      thread_id: h.bridge.ctx.config.config.default_thread,
      via: 'headless',
    })
    const everything = `${out.join('\n')}\n${err.join('\n')}`
    expect(everything).not.toContain(key.pkcs8)
    expect(everything).not.toMatch(/pkcs8|private/i)
  })

  test('a damaged key file is a plain error that quotes nothing from the file', async () => {
    h = await startHarness({ startBridge: false })
    const SECRET_TEXT = 'SECRETKEYBYTES-0123456789'
    writeFileSync(paths(h.home).bridgeKey, `{"v":1,"pkcs8":"${SECRET_TEXT}"`, { mode: 0o600 }) // cut off, not valid JSON
    const { out, err, io } = cliIO()
    expect(
      await runCli(['schedules', 'notify', 'x'], io, { TALOS_APP_HOME: h.home, TALOS_APP_RELAY_URL: h.relay.httpUrl }),
    ).not.toBe(0)
    expect(`${out.join('\n')}\n${err.join('\n')}`).not.toContain(SECRET_TEXT)
  })
})

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

describe('a key-less command that is asked to sign for itself', () => {
  test('says where files and attachments go, in plain words', async () => {
    const relay = countingRelay()
    try {
      const { env } = await commandHome(relay.url)
      const b = await Bridge.create({ env: loadEnv(env), headless: true, keyless: true })
      try {
        await expect(b.ctx.http.getDigest()).rejects.toThrow(
          'Sending files and reading attachments go through Talos. Ask the agent in a thread to do it.',
        )
      } finally {
        await b.stop()
      }
    } finally {
      relay.stop()
    }
  })
})

// ---- review F2: an answer lost after the bridge took the line is not "not sent" ----------------------------------------------

const ANSWER_LOST =
  'Talos stopped answering before it said this was sent. It may or may not have gone, so check the thread before you send it again.'

/** A bridge that reads the line and then closes, or never answers. */
function lossyBridge(home: string, mode: 'close' | 'hang') {
  mkdirSync(join(home, 'run'), { recursive: true, mode: 0o700 })
  const open: import('node:net').Socket[] = []
  const server = createServer((s) => {
    open.push(s)
    s.once('data', () => {
      if (mode === 'close') s.destroy()
    })
  })
  server.listen(paths(home).hubSock)
  return {
    stop: () =>
      new Promise<void>((r) => {
        for (const s of open) s.destroy()
        server.close(() => r())
      }),
  }
}

describe('an answer that was lost', () => {
  for (const mode of ['close', 'hang'] as const) {
    test(`${mode}: callBridge says it may or may not have gone, never "not sent"`, async () => {
      const { home } = await commandHome('http://127.0.0.1:1')
      const bridge = lossyBridge(home, mode)
      try {
        const e = await callBridge(paths(home).hubSock, 'digest', {}, { timeoutMs: 300 }).catch((x) => x as Error)
        expect(e).toBeInstanceOf(Error)
        expect((e as Error).message).toBe(ANSWER_LOST)
        expect(e).not.toBeInstanceOf(BridgeNotRunningError)
      } finally {
        await bridge.stop()
      }
    })
  }

  test('a post whose answer is lost is reported that way, and the agent is not told to send it again as if nothing went', async () => {
    const { home, env } = await commandHome('http://127.0.0.1:1')
    const bridge = lossyBridge(home, 'close')
    try {
      const { out, err, io } = cliIO()
      expect(await runCli(['post', 'general', 'nightly'], io, env)).toBe(1)
      const text = `${out.join('\n')}\n${err.join('\n')}`
      expect(text).toContain(ANSWER_LOST)
      expect(text).not.toContain('nothing was sent')
    } finally {
      await bridge.stop()
    }
  })

  test('status does not wait 45 s on a bridge that took the line and said nothing: it says so', async () => {
    const relay = countingRelay()
    const { home, env } = await commandHome(relay.url)
    const bridge = lossyBridge(home, 'hang')
    try {
      const { out, io } = cliIO()
      const t0 = Date.now()
      await runCli(['status'], io, env, { bridgeAnswerMs: 300 })
      expect(Date.now() - t0).toBeLessThan(t(5000))
      expect(out.join('\n')).toContain('unknown (Talos did not answer in time)')
    } finally {
      await bridge.stop()
      relay.stop()
    }
  })
})

// ---- review F5: a damaged key file is never quoted -----------------------------------------------------------------------------

describe('a damaged bridge.key is never quoted', () => {
  test('doctor and the key readers say one fixed thing, and none of the key bytes', async () => {
    const home = join(tempHome(), 'app')
    mkdirSync(home, { recursive: true, mode: 0o700 })
    const k = await newStoredKey()
    const SECRET = k.pkcs8.replace(/[^A-Za-z0-9]/g, '').slice(-24) // the key bytes, not the fixed ASN.1 header
    // the private value is a bare token, so the JSON parser's own error would name it
    writeFileSync(paths(home).bridgeKey, `{"v":1,"pkcs8":${SECRET},"public":"${k.public}","key_id":"${k.key_id}"}`, {
      mode: 0o600,
    })
    const { out, err, io } = cliIO()
    await runCli(['doctor'], io, { TALOS_APP_HOME: home }, { wsl: { isWsl: false } as never })
    const all = `${out.join('\n')}\n${err.join('\n')}`
    expect(all).not.toContain(SECRET)
    expect(all).toMatch(/FAIL\s+bridge key: .*is not a bridge key file/)
    for (const read of [() => readKeyPublic(paths(home).bridgeKey), () => loadKeyFile(paths(home).bridgeKey)]) {
      const e = await Promise.resolve()
        .then(read)
        .catch((x) => x as Error)
      expect((e as Error).message).not.toContain(SECRET)
      expect((e as Error).message).toContain('is not a bridge key file')
    }
  })
})

// ---- round 3: R1 (a thread session's status and doctor) and R2 (the Linux words) -------------------------------------------------

describe('status and doctor inside a thread session', () => {
  test('they do not call the relay check a refusal: the row says a thread session does not make it, and the bridge is never asked', async () => {
    h = await startHarness()
    const env = {
      TALOS_APP_HOME: h.home,
      TALOS_APP_RELAY_URL: h.relay.httpUrl,
      TALOS_APP_WORKER_THREAD: 'general',
      TALOS_APP_WORKER_NONCE: 'test-nonce-0123456789abcdef',
    }
    const before = h.relay.http.filter((r) => r.path.startsWith('/bridge/digest')).length
    const s = cliIO()
    await runCli(['status'], s.io, env)
    const text = s.out.join(' ')
    expect(text).toMatch(/relay accepts this (Mac|computer): unknown \(a thread session does not make this check\)/)
    expect(text).not.toContain('NO.')
    expect(text).not.toContain("isn't available in a thread session")
    const d = cliIO()
    await runCli(['doctor', '--agent-dir', h.home], d.io, env, { wsl: { isWsl: false } as never })
    const dt = d.out.join(' ')
    expect(dt).toMatch(/relay accepts this (Mac|computer)\s*:? ?.*not made from a thread session|thread session/)
    expect(dt).not.toContain("isn't available in a thread session")
    expect(h.relay.http.filter((r) => r.path.startsWith('/bridge/digest')).length).toBe(before)
  })

  test('Main is as before: it asks, and the answer is yes', async () => {
    h = await startHarness()
    const s = cliIO()
    await runCli(['status'], s.io, { TALOS_APP_HOME: h.home, TALOS_APP_RELAY_URL: h.relay.httpUrl })
    expect(s.out.join(' ')).toMatch(/relay accepts this (Mac|computer): yes/)
  })
})

describe('the status line when Talos does not answer, on either computer', () => {
  test('never says NO', async () => {
    const relay = countingRelay()
    const { home, env } = await commandHome(relay.url)
    const bridge = lossyBridge(home, 'hang')
    try {
      const { out, io } = cliIO()
      await runCli(['status'], io, env, { bridgeAnswerMs: 300 })
      const line = out.find((l) => l.startsWith('relay accepts this')) ?? ''
      expect(line).toMatch(/^relay accepts this (Mac|computer): unknown \(Talos did not answer in time\)$/)
    } finally {
      await bridge.stop()
      relay.stop()
    }
  })
})
