// The real bridge CLI (`talos-app join`, run by bun as a child process) against a real relay on loopback: the invite parser, the
// key, the signed request, the relay's checks and the stored key all meet here, and the joined key then passes a real signed hello.
import { execFile, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  type BridgeKeyPair,
  b64urlDecode,
  b64urlEncode,
  bridgeKeyFingerprintFromB64,
  bridgeKeyId,
  importBridgePrivateKey,
  randomBytes,
} from '@talos-app/protocol'
import { FakeBridge, fakeClock, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { authState } from '../../src/auth/state.ts'
import { NoopTransport } from '../../src/core/push.ts'
import { loadEnv } from '../../src/env.ts'
import { type RunningRelay, startRelay } from '../../src/index.ts'
import { TEST_DATA_KEY } from '../helpers/fake-services.ts'

const run = promisify(execFile)
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'bridge', 'src', 'cli.ts')
const BUN_DIR = join(homedir(), '.bun', 'bin')
const PATH = `${process.env.PATH ?? ''}:${BUN_DIR}`
const hasBun = spawnSync('bun', ['--version'], { env: { PATH } }).status === 0

const dirs: string[] = []
let relay: RunningRelay | undefined

afterEach(async () => {
  await relay?.stop()
  relay = undefined
  resetAuthImplementation()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port
      s.close(() => resolve(port))
    })
  })

async function joinCli(link: string): Promise<{ json: Record<string, unknown>; home: string }> {
  const home = mkdtempSync(join(tmpdir(), 'talos-join-home-'))
  dirs.push(home)
  return { json: await joinCliIn(home, link), home }
}

async function joinCliIn(home: string, link: string): Promise<Record<string, unknown>> {
  const tmp = mkdtempSync(join(tmpdir(), 'talos-join-tmp-'))
  dirs.push(tmp)
  // a clean environment: no TALOS_*, CLAUDE_*; only what bun needs plus this run's home
  const { stdout } = await run('bun', ['run', CLI, 'join', '--link', link, '--json'], {
    env: { PATH, HOME: tmp, TMPDIR: tmp, TALOS_APP_HOME: home, TALOS_APP_JOIN_DEV: '1' }, // a loopback relay is a developer's own: join refuses it without this
    timeout: t(60_000),
  }).catch((e: { stdout?: string }) => ({ stdout: e.stdout ?? '' }))
  return JSON.parse(stdout.trim().split('\n').at(-1) ?? 'null')
}

// skip: the bridge CLI runs on bun; a machine without it cannot run this one
describe.skipIf(!hasBun)('talos-app join against a real relay', () => {
  it(
    'joins, saves the relay URL, recovers a lost answer with the same key, and the key then signs a real hello',
    async () => {
      const code = b64urlEncode(randomBytes(16))
      const port = await freePort()
      const origin = `http://127.0.0.1:${port}`
      resetAuthImplementation()
      const data = mkdtempSync(join(tmpdir(), 'talos-join-relay-'))
      dirs.push(data)
      relay = await startRelay({
        env: loadEnv({
          NODE_ENV: 'test',
          DATA_DIR: data,
          PUBLIC_ORIGIN: origin,
          RP_ID: '127.0.0.1',
          DATA_KEY: TEST_DATA_KEY,
          LOG_LEVEL: 'silent',
          JOIN_CODE: code,
          JOIN_CODE_EXPIRES_AT: new Date(Date.now() + 24 * 3600_000).toISOString(),
        }),
        host: '127.0.0.1',
        port,
        clock: fakeClock(new Date().toISOString()),
        transport: new NoopTransport(),
      })

      const link = `“${origin}/join#c=${code}”.` // pasted from a chat: smart quotes and a full stop
      const a = await joinCli(link)
      const keyFile = JSON.parse(readFileSync(join(a.home, 'bridge.key'), 'utf8')) as { public: string; pkcs8: string }
      expect(a.json).toEqual({ ok: true, host: `127.0.0.1:${port}`, fp: bridgeKeyFingerprintFromB64(keyFile.public) })
      expect(readFileSync(join(a.home, 'bridge.env'), 'utf8')).toContain(`TALOS_APP_RELAY_URL=${origin}`)
      expect(authState(relay.services).core.activeKey()?.publicKeyB64).toBe(keyFile.public)

      // the same machine asks again (its answer was lost): ok again, the same fingerprint
      expect(await joinCliIn(a.home, link)).toEqual(a.json)
      // another machine with the same invite is told it was used, and keeps its relay address unset
      const b = await joinCli(link)
      expect(b.json).toEqual({
        ok: false,
        why: 'This invite was already used. If that was this Mac and it was reset, ask the person who sent it to reset the server.',
      })
      expect(() => readFileSync(join(b.home, 'bridge.env'))).toThrow()

      // and the enrolled key passes the relay's ordinary signed hello
      const key: BridgeKeyPair = {
        privateKey: await importBridgePrivateKey(keyFile.pkcs8),
        publicKeyB64: keyFile.public,
        keyId: bridgeKeyId(b64urlDecode(keyFile.public)),
        privateKeyPkcs8B64: keyFile.pkcs8,
      }
      const bridge = new FakeBridge({ relayWs: `ws://127.0.0.1:${port}`, key })
      await bridge.connect()
      expect(bridge.connected).toBe(true)
      bridge.close()
    },
    t(120_000),
  )
})
