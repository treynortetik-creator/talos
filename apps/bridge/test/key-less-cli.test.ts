// R0754 step 1: only the live bridge loads the private key. Commit 1: status, doctor and the "relay turned away this key" hint
// need the key id or the public key only, so they read those two fields and never build the private key.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { runCli } from '../src/cli.ts'
import { paths } from '../src/config.ts'
import { loadKeyFile, newStoredKey, readKeyPublic } from '../src/keys.ts'
import { type Harness, startHarness, tempHome } from './helpers.ts'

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
})

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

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
    await runCli(['doctor'], io, { TALOS_APP_HOME: home })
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

function lossyBridge(home: string) {
  mkdirSync(join(home, 'run'), { recursive: true, mode: 0o700 })
  return createServer((s) => s.once('data', () => s.destroy())).listen(paths(home).hubSock)
}

test('a post whose answer is lost is reported that way, and the agent is not told to send it again as if nothing went', async () => {
  const { home, env } = await commandHome('http://127.0.0.1:1')
  const bridge = lossyBridge(home)
  try {
    const { out, err, io } = cliIO()
    expect(await runCli(['post', 'general', 'nightly'], io, env)).toBe(1)
    const text = `${out.join('\n')}\n${err.join('\n')}`
    expect(text).toContain('It may or may not have gone, so check the thread before you send it again.')
    expect(text).not.toContain('nothing was sent')
  } finally {
    bridge.close()
  }
})
