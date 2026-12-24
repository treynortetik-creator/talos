// gate-reads: apps/bridge/src/*
// The real `talos-app join` (the bridge CLI, run by bun as its own process) against the real relay join handler over HTTP: the first
// join, then `join --replace` from a normally joined Mac, and the refusals. No fake relay: the relay checks the signatures the CLI makes.
// The relay sits on a loopback port, so the invite is a developer's (plain http) and the child runs with TALOS_APP_JOIN_DEV=1.
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { b64urlEncode, randomBytes } from '@talos-app/protocol'
import { bridgeChildEnv, fakeClock, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { seedJoinCode } from '../../src/auth/join-store.ts'
import { authState } from '../../src/auth/state.ts'
import { NoopTransport } from '../../src/core/push.ts'
import { loadEnv } from '../../src/env.ts'
import { type RunningRelay, startRelay } from '../../src/index.ts'
import { TEST_DATA_KEY } from '../helpers/fake-services.ts'

vi.setConfig({ testTimeout: t(120_000) })

const REPO = resolve(__dirname, '../../../..')
const CLI = join(REPO, 'apps/bridge/src/cli.ts')
const newCode = () => b64urlEncode(randomBytes(16))
const dirs: string[] = []
let relay: RunningRelay | undefined
let origin = ''

afterEach(async () => {
  await relay?.stop()
  relay = undefined
  resetAuthImplementation()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'talos-join-e2e-'))
  dirs.push(d)
  return d
}

const freePort = () =>
  new Promise<number>((ok, fail) => {
    const s = createServer()
    s.once('error', fail)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number }
      s.close(() => ok(port))
    })
  })

async function up(code: string) {
  const port = await freePort()
  origin = `http://127.0.0.1:${port}`
  relay = await startRelay({
    env: loadEnv({
      NODE_ENV: 'test',
      DATA_DIR: tmp(),
      PUBLIC_ORIGIN: origin,
      RP_ID: '127.0.0.1',
      DATA_KEY: TEST_DATA_KEY,
      LOG_LEVEL: 'silent',
      JOIN_CODE: code,
      JOIN_CODE_EXPIRES_AT: new Date(Date.now() + 3 * 24 * 3600_000).toISOString(),
    }),
    host: '127.0.0.1',
    port,
    clock: fakeClock(new Date().toISOString()),
    transport: new NoopTransport(),
  })
}

/** `talos-app join --link <invite> ... --json` as a child process (the relay lives in this process, so never a blocking spawn). */
function runJoin(home: string, code: string, ...flags: string[]) {
  const argv = ['bun', 'run', CLI, 'join', '--link', `${origin}/join#c=${code}`, ...flags, '--json']
  const child = spawn(argv[0] as string, argv.slice(1), {
    cwd: join(REPO, 'apps/bridge'),
    // join refuses agent sessions (fromAgent in cli-main.ts): a run from inside Claude Code or a worker must not pass that on
    env: bridgeChildEnv(argv, {
      TALOS_APP_HOME: home,
      TALOS_TEST_ROOT: home,
      TALOS_APP_JOIN_DEV: '1',
      CLAUDECODE: undefined,
      TALOS_APP_WORKER_NONCE: undefined,
      TALOS_APP_WORKER_THREAD: undefined,
    }).env,
  })
  let out = ''
  let err = ''
  child.stdout.on('data', (d) => {
    out += d.toString()
  })
  child.stderr.on('data', (d) => {
    err += d.toString()
  })
  return new Promise<{ ok: boolean; why?: string }>((done, fail) => {
    child.once('error', (e) => fail(new Error(`could not start bun (is it on PATH?): ${e.message}`)))
    child.once('close', (code) => {
      const line = out.trim().split('\n').pop()
      if (!line)
        return fail(new Error(`talos-app join printed nothing (exit ${code}); stderr: ${err.trim() || '(empty)'}`))
      done(JSON.parse(line))
    })
  })
}

const publicKey = (home: string) => JSON.parse(readFileSync(join(home, 'bridge.key'), 'utf8')).public as string
const trusted = () =>
  authState((relay as RunningRelay).services)
    .core.trustedKeys()
    .map((k) => k.publicKeyB64)
const another = () => {
  const r = relay as RunningRelay
  const c = newCode()
  seedJoinCode(authState(r.services).core.db, c, r.services.clock.now())
  return c
}

describe('talos-app join against the real relay', () => {
  it('a Mac that joined normally moves to a new key with --replace: the relay swaps, and the old key is gone', async () => {
    const first = newCode()
    await up(first)
    const home = tmp()
    expect((await runJoin(home, first)).ok).toBe(true)
    const before = publicKey(home)
    expect(trusted()).toEqual([before])

    const r = await runJoin(home, another(), '--replace')
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true })
    const after = publicKey(home)
    expect(after).not.toBe(before)
    expect(trusted()).toEqual([after])
  })

  it('a plain invite from another Mac, or --replace from a Mac that holds no enrolled key, is refused: nothing changes', async () => {
    const first = newCode()
    await up(first)
    const home = tmp()
    await runJoin(home, first)
    const key = publicKey(home)
    const second = another()
    const stranger = await runJoin(tmp(), second)
    expect(stranger).toMatchObject({ ok: false })
    expect(stranger.why).toContain('already connected to this Talos server')
    expect(await runJoin(tmp(), second, '--replace')).toMatchObject({ ok: false })
    expect(trusted()).toEqual([key])
    expect(publicKey(home)).toBe(key)
  })
})
