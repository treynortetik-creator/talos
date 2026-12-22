// `talos-app relay-local` and the tailscale serve helpers, with a FAKE tailscale and a FAKE launchctl (never the real ones).
// The plist and the launchd install/status/off cases are in relay-local-launchd.test.ts.
import { afterEach, describe, expect, it } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BridgeEnv } from '../src/config.ts'
import * as TS from '../src/peer/tailscale-serve.ts'
import {
  checkServeReady,
  diagnose,
  parseTailscaleStatus,
  runServe,
  serveArgs,
  serveOffArgs,
  serveShowsPort,
  type TailscaleRunner,
  type TsResult,
} from '../src/peer/tailscale-serve.ts'
import { cmdRelayLocal, ensureEnvFile, newVapidKeys, parseEnvFile, type RelayLocalDeps } from '../src/relay-local.ts'
import { LABEL, PLIST_NAME } from '../src/relay-local-launchd.ts'

const NAME = 'machine.example-tailnet.ts.net'
const status = (o: { state?: string; https?: boolean; dns?: string } = {}) =>
  JSON.stringify({
    BackendState: o.state ?? 'Running',
    Self: {
      DNSName: `${o.dns ?? NAME}.`,
      TailscaleIPs: ['100.64.0.7', 'fd7a:115c:a1e0::1'],
      CapMap: o.https === false ? { 'file-sharing': [] } : { https: [] },
    },
  })
const ok = (stdout = ''): TsResult => ({ code: 0, stdout, stderr: '' })

type Call = { cmd: string; args: readonly string[] }
type TsOpts = { status?: TsResult; serve?: TsResult; served?: string; serveNoop?: boolean; serveStatusFails?: boolean }
const webConfig = (proxy: string, host = NAME) =>
  JSON.stringify({ TCP: { '443': { HTTPS: true } }, Web: { [`${host}:443`]: { Handlers: { '/': { Proxy: proxy } } } } })
function fakeTailscale(calls: Call[], o: TsOpts = {}): TailscaleRunner {
  let served = o.served ?? '{}'
  return async (args) => {
    calls.push({ cmd: 'tailscale', args })
    if (args[0] === 'status') return o.status ?? ok(status())
    if (args[0] === 'serve' && args[1] === 'status')
      return o.serveStatusFails ? { code: 1, stdout: '', stderr: 'x' } : ok(served)
    if (args[0] === 'serve' && args.at(-1) === 'off') {
      served = '{}'
      return o.serve ?? ok()
    }
    const r = o.serve ?? ok()
    if (r.code === 0 && !o.serveNoop) served = webConfig(String(args.at(-1)))
    return r
  }
}
/** A launchctl that remembers whether the agent is loaded: bootstrap loads it, bootout unloads it. */
function fakeLaunchctl(calls: Call[], live: { on: boolean }, fail?: string) {
  return async (args: readonly string[]) => {
    calls.push({ cmd: 'launchctl', args })
    if (args[0] === fail) return { code: 5, stdout: '', stderr: 'tskey-auth-SECRET Input/output error' }
    if (args[0] === 'print')
      return live.on
        ? { code: 0, stdout: `${LABEL} = {\n\tstate = running\n\tpid = 4242\n}\n`, stderr: '' }
        : { code: 113, stdout: '', stderr: 'Could not find service' }
    if (args[0] === 'bootstrap') live.on = true
    if (args[0] === 'bootout') live.on = false
    return { code: 0, stdout: '', stderr: '' }
  }
}

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function setup(
  o: { ts?: TsOpts; failCtl?: string; platform?: string; healthy?: boolean; live?: boolean; noDist?: boolean } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'relay-local-'))
  dirs.push(root)
  const calls: Call[] = []
  const live = { on: false }
  const userHome = join(root, 'fakehome')
  mkdirSync(userHome, { recursive: true })
  const node = join(root, 'node')
  const relayDir = join(root, 'repo', 'apps', 'relay')
  const webDir = join(root, 'repo', 'apps', 'web', 'dist')
  if (!o.noDist) {
    writeFileSync(node, '#!/bin/sh\n', { mode: 0o755 })
    mkdirSync(join(relayDir, 'dist'), { recursive: true })
    writeFileSync(join(relayDir, 'dist', 'index.js'), '')
    mkdirSync(webDir, { recursive: true })
  }
  const deps: RelayLocalDeps = {
    platform: o.platform ?? 'darwin',
    tailscale: fakeTailscale(calls, o.ts),
    launchctl: fakeLaunchctl(calls, live, o.failCtl),
    uid: 501,
    health: async () => o.healthy ?? true,
    // the relay's own port follows the agent; another app's port (3000) is live or dead as the case says
    isLive: async (port) => (port === 3000 ? (o.live ?? true) : live.on),
    node,
    nodeMajor: () => 24,
    relayDir,
    webDir,
    unitDir: join(userHome, 'Library', 'LaunchAgents'),
    logDir: join(userHome, 'Library', 'Logs', 'Talos'),
    userHome,
  }
  const out: string[] = []
  const err: string[] = []
  let clock = 0
  const io = {
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
    prompt: async () => '',
    sleep: async (ms: number) => {
      clock += ms
    },
    now: () => clock,
  }
  const env = { home: join(userHome, 'talos-home') } as BridgeEnv
  return { root, calls, deps, out, err, clock: () => clock, run: (a: string[]) => cmdRelayLocal(env, a, io, deps), env }
}

describe('tailscale status and serve arguments', () => {
  it('reads state, name, tailnet address and the https capability', () => {
    expect(parseTailscaleStatus(status())).toEqual({
      backendState: 'Running',
      dnsName: NAME,
      tailnetIpv4: ['100.64.0.7'],
      httpsEnabled: true,
    })
    expect(parseTailscaleStatus(status({ https: false }))?.httpsEnabled).toBe(false)
    expect(parseTailscaleStatus('not json')).toBeUndefined()
    expect(parseTailscaleStatus(status({ dns: 'evil.example.com' }))?.dnsName).toBeUndefined()
  })
  it('serve publishes the loopback port on 443; serve-off names the path so only our handler goes', () => {
    expect(serveArgs(8787)).toEqual(['serve', '--bg', '--https=443', 'http://127.0.0.1:8787'])
    expect(serveOffArgs()).toEqual(['serve', '--https=443', '--set-path=/', 'off'])
    expect(serveOffArgs().join(' ')).toContain('--set-path=/')
  })
  it('sees our port in serve status', () => {
    const j = JSON.stringify({ Web: { [`${NAME}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } } } } })
    expect(serveShowsPort(j, 8787)).toBe(true)
    expect(serveShowsPort(j, 9000)).toBe(false)
    expect(serveShowsPort('{}', 8787)).toBe(false)
  })
})

describe('refusals, in one sentence each', () => {
  const cases: Array<[string, TsResult, RegExp]> = [
    ['logged out', ok(status({ state: 'NeedsLogin' })), /not signed in.*sudo tailscale up/],
    ['stopped', ok(status({ state: 'Stopped' })), /not running/],
    ['no https capability', ok(status({ https: false })), /HTTPS certificates are off.*admin\/dns/],
    ['not installed', { code: null, stdout: '', stderr: '', missing: true }, /not installed/],
    ['timeout', { code: null, stdout: '', stderr: '', timedOut: true }, /did not answer in time/],
    ['daemon down', { code: 1, stdout: '', stderr: 'Tailscale is stopped' }, /not running/],
  ]
  for (const [label, res, re] of cases) {
    it(`refuses when ${label}, and never calls serve`, async () => {
      const calls: Call[] = []
      const r = await checkServeReady(fakeTailscale(calls, { status: res }))
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.why).toMatch(re)
      expect(calls.some((c) => c.args[0] === 'serve')).toBe(false)
    })
  }
  it('names a permission failure and points at the operator setting', async () => {
    const r = await runServe(
      fakeTailscale([], { serve: { code: 1, stdout: '', stderr: 'Access denied: serve config denied' } }),
      8787,
    )
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.why).toContain('sudo tailscale set --operator=$USER')
  })
  it('never echoes stderr that holds a key', async () => {
    const stderr = 'error with tskey-auth-kAbC123-secretsecret and node name'
    expect(diagnose(stderr)).toBe('unknown')
    const r = await runServe(fakeTailscale([], { serve: { code: 1, stdout: '', stderr } }), 8787)
    expect(JSON.stringify(r)).not.toContain('tskey')
    expect(JSON.stringify(r)).not.toContain('secretsecret')
    const s = setup({ ts: { serve: { code: 1, stdout: '', stderr } } })
    expect(await s.run(['install'])).toBe(1)
    expect(JSON.stringify([s.out, s.err])).not.toContain('tskey')
  })
})

describe('the env file', () => {
  it('preserves an env file that cannot be read', () => {
    const d = mkdtempSync(join(tmpdir(), 'relay-env-'))
    dirs.push(d)
    const p = join(d, 'relay.env')
    symlinkSync('relay.env', p)
    expect(() => ensureEnvFile(p)).toThrow(/ELOOP/)
    expect(readlinkSync(p)).toBe('relay.env')
  })
  it('is mode 600 and keeps its keys on a second run', () => {
    const d = mkdtempSync(join(tmpdir(), 'relay-env-'))
    dirs.push(d)
    const p = join(d, 'sub', 'relay.env')
    ensureEnvFile(p)
    expect(statSync(p).mode & 0o777).toBe(0o600)
    const first = readFileSync(p, 'utf8')
    expect(first).toMatch(/^DATA_KEY=.{44}$/m)
    expect(first).toMatch(/^VAPID_PUBLIC_KEY=/m)
    chmodSync(p, 0o644)
    expect(statSync(p).mode & 0o777).toBe(0o644)
    ensureEnvFile(p)
    expect(statSync(p).mode & 0o777).toBe(0o600)
    expect(readFileSync(p, 'utf8')).toBe(first)
    // A partial key file retains the key already in use.
    writeFileSync(p, 'DATA_KEY=mine\n')
    ensureEnvFile(p)
    const t = readFileSync(p, 'utf8')
    expect(t).toContain('DATA_KEY=mine')
    expect(t).toContain('VAPID_PRIVATE_KEY=')
    expect(statSync(p).mode & 0o777).toBe(0o600)
  })
  it('R1-5: never mints a new DATA_KEY when the data folder already holds relay.sqlite', () => {
    const d = mkdtempSync(join(tmpdir(), 'relay-env-'))
    dirs.push(d)
    mkdirSync(join(d, 'data'))
    writeFileSync(join(d, 'data', 'relay.sqlite'), 'x')
    const p = join(d, 'relay.env')
    expect(() => ensureEnvFile(p, { dataDir: join(d, 'data') })).toThrow(/DATA_KEY/)
    expect(existsSync(p)).toBe(false)
    // with the key present, the same folder is fine
    writeFileSync(p, 'DATA_KEY=mine\n', { mode: 0o600 })
    expect(() => ensureEnvFile(p, { dataDir: join(d, 'data') })).not.toThrow()
  })
  it('R1-5: a stale tmp file is replaced, and the new file is mode 600 from its first byte', () => {
    const d = mkdtempSync(join(tmpdir(), 'relay-env-'))
    dirs.push(d)
    const p = join(d, 'relay.env')
    writeFileSync(`${p}.tmp`, 'STALE=1\n', { mode: 0o644 })
    ensureEnvFile(p)
    expect(readFileSync(p, 'utf8')).not.toContain('STALE')
    expect(statSync(p).mode & 0o777).toBe(0o600)
    expect(existsSync(`${p}.tmp`)).toBe(false)
  })
  it('R1-8: refuses a relay.env that sets what the unit must decide', () => {
    for (const k of [
      'RELAY_BIND_HOST',
      'PORT',
      'PUBLIC_ORIGIN',
      'RP_ID',
      'VAPID_SUBJECT',
      'IGNORE_X_REAL_IP',
      'DATA_DIR',
    ]) {
      const d = mkdtempSync(join(tmpdir(), 'relay-env-'))
      dirs.push(d)
      const p = join(d, 'relay.env')
      writeFileSync(p, `DATA_KEY=mine\n${k}=0.0.0.0\n`, { mode: 0o600 })
      expect(() => ensureEnvFile(p), k).toThrow(new RegExp(k))
    }
  })
  it('makes VAPID keys web-push accepts (65-byte public point, 32-byte private)', () => {
    const k = newVapidKeys()
    expect(Buffer.from(k.pub, 'base64url').length).toBe(65)
    expect(Buffer.from(k.priv, 'base64url').length).toBe(32)
  })
})

describe('install', () => {
  it('refuses a public Funnel on the HTTPS port before starting the service', async () => {
    const config = (port: number, enabled: boolean) => JSON.stringify({ AllowFunnel: { [`${NAME}:${port}`]: enabled } })
    const s = setup({ ts: { served: config(443, true) } })
    expect(await s.run(['install'])).toBe(1)
    expect(s.err.join(' ')).toContain('Funnel')
    expect(s.calls.some((c) => c.cmd === 'launchctl' || c.args.includes('--bg'))).toBe(false)
    for (const served of [config(8443, true), config(443, false)]) {
      expect(await setup({ ts: { served } }).run(['install'])).toBe(0)
    }
  })
  it('reports an already published relay as public in status and install', async () => {
    const served = JSON.stringify({
      ...JSON.parse(webConfig('http://127.0.0.1:8787')),
      AllowFunnel: { [`${NAME}:443`]: true },
    })
    const s = setup({ ts: { served } })
    expect(await s.run(['status'])).toBe(1) // the agent is not loaded yet; the publication lines are still printed
    expect(s.out).toContain('published by tailscale serve: yes')
    expect(s.out.join(' ')).toContain('PUBLIC via Funnel on :443')
    expect(await s.run(['install'])).toBe(1)
    expect(s.err.join(' ')).toContain('PUBLIC via Funnel on :443')
  })
  it('removes only its own handler when Funnel turns on during publish', async () => {
    for (const target of [8787, 3000]) {
      const calls: string[][] = []
      const run: TailscaleRunner = async (args) => {
        calls.push([...args])
        if (calls.length === 3)
          return ok(
            JSON.stringify({
              ...JSON.parse(webConfig(`http://127.0.0.1:${target}`)),
              AllowFunnel: { [`${NAME}:443`]: true },
            }),
          )
        return ok('{}')
      }
      expect((await TS.publishServe(run, 8787, NAME, async () => true)).ok).toBe(false)
      expect(calls.some((args) => args.at(-1) === 'off')).toBe(target === 8787)
    }
  })
  it('publishes on a fresh machine with null Serve status', async () => {
    const s = setup({ ts: { served: 'null' } })
    expect(await s.run(['install'])).toBe(0)
  })
  it('R1-3: a relay that needs 35 s (a loaded Mac) is waited for, and the wait ends when it answers', async () => {
    const s = setup()
    s.deps.health = async () => s.clock() >= 35_000
    expect(await s.run(['install'])).toBe(0)
    expect(s.clock()).toBeGreaterThanOrEqual(35_000)
    expect(s.clock()).toBeLessThan(37_000)
  })
  it('R1-4: refuses when another app holds the root of :443, and when the serve status cannot be read', async () => {
    const other = setup({ ts: { served: webConfig('http://127.0.0.1:3000') }, live: true })
    expect(await other.run(['install'])).toBe(1)
    expect(other.calls.some((c) => c.args[1] === '--bg')).toBe(false)
    expect(other.err.join('\n')).toMatch(/already (published|in use|holds)/i)
    const unread = setup({ ts: { serveStatusFails: true } })
    expect(await unread.run(['install'])).toBe(1)
    expect(unread.calls.some((c) => c.args[1] === '--bg')).toBe(false)
  })
  it('R1-4: a dead loopback holder, or our own, is replaced without refusing', async () => {
    const dead = setup({ ts: { served: webConfig('http://127.0.0.1:3000') }, live: false })
    expect(await dead.run(['install'])).toBe(0)
    const ours = setup({ ts: { served: webConfig('http://127.0.0.1:8787') } })
    expect(await ours.run(['install'])).toBe(0)
  })
  it('R1-4: fails when serve exits 0 but our port is not published afterwards', async () => {
    const s = setup({ ts: { serveNoop: true } })
    expect(await s.run(['install'])).toBe(1)
    expect(s.err.join('\n')).toMatch(/not published|did not publish|nothing/i)
    expect(s.out.join('\n')).not.toContain('is published at')
  })
  it('R1-4: a status with no capability map means HTTPS is unknown: refuse', async () => {
    const noCap = JSON.stringify({
      BackendState: 'Running',
      Self: { DNSName: `${NAME}.`, TailscaleIPs: ['100.64.0.7'] },
    })
    const r = await checkServeReady(fakeTailscale([], { status: ok(noCap) }))
    expect(r.ok).toBe(false)
  })
  it('install does not accept --name (the name comes from Tailscale)', async () => {
    const s = setup()
    expect(await s.run(['install', '--name', NAME])).toBe(2)
    expect(s.calls).toEqual([])
  })
  it('names a launchd failure without echoing launchctl stderr, and does not publish', async () => {
    const s = setup({ failCtl: 'bootstrap' })
    expect(await s.run(['install'])).toBe(1)
    expect(s.calls.some((c) => c.cmd === 'tailscale' && c.args[1] === '--bg')).toBe(false)
    expect(s.err.join('\n')).not.toContain('tskey')
  })
  it('writes nothing when Tailscale refuses first', async () => {
    const s = setup({ ts: { status: ok(status({ state: 'NeedsLogin' })) } })
    expect(await s.run(['install'])).toBe(1)
    expect(s.calls.some((c) => c.cmd === 'launchctl')).toBe(false)
    expect(existsSync(join(s.deps.unitDir, PLIST_NAME))).toBe(false)
  })
})

describe('off a Mac', () => {
  it('every subcommand refuses with a macOS-only sentence and touches nothing', async () => {
    for (const sub of ['unit', 'install', 'off', 'status']) {
      const s = setup({ platform: 'linux' })
      expect(await s.run([sub]), sub).toBe(1)
      expect(s.err.join('\n'), sub).toContain('macOS only')
      expect(s.calls, sub).toEqual([])
      expect(existsSync(s.deps.unitDir), sub).toBe(false)
    }
    // an unknown subcommand is still a usage error, not a platform refusal
    expect(await setup({ platform: 'linux' }).run(['bogus'])).toBe(2)
  })
  it('refuses the same way when the platform is not named at all', async () => {
    const s = setup()
    s.deps.platform = undefined
    expect(await s.run(['install'])).toBe(1)
    expect(s.err.join('\n')).toContain('macOS only')
  })
})

describe('relay-local off', () => {
  it('removes only our handler, and says plainly when there is nothing of ours', async () => {
    const s = setup({ ts: { served: webConfig('http://127.0.0.1:8787') } })
    expect(await s.run(['off'])).toBe(0)
    expect(s.calls.some((c) => c.args.join(' ') === 'serve --https=443 --set-path=/ off')).toBe(true)
    const none = setup()
    expect(await none.run(['off'])).toBe(0)
    expect(none.calls.some((c) => c.args.at(-1) === 'off')).toBe(false)
    expect(none.out.join('\n')).toMatch(/nothing/i)
  })
  it("leaves another app's handler alone", async () => {
    const s = setup({ ts: { served: webConfig('http://127.0.0.1:3000') }, live: true })
    expect(await s.run(['off'])).toBe(0) // on a Mac off still stops the agent, so a refused unpublish is not an exit 1
    expect(s.out.join('\n')).toContain('left alone')
    expect(s.calls.some((c) => c.args.at(-1) === 'off')).toBe(false)
  })
  it("R2-1: a stopped other app's route (a dead holder) is left alone, not removed", async () => {
    const s = setup({ ts: { served: webConfig('http://127.0.0.1:3000') }, live: false })
    expect(await s.run(['off'])).toBe(0)
    expect(s.out.join('\n')).toContain('left alone')
    expect(s.calls.some((c) => c.args.at(-1) === 'off')).toBe(false)
  })
  it('R2-1: a relay installed with --port 9000 is removed by a plain off (the port comes from the unit)', async () => {
    const s = setup()
    expect(await s.run(['install', '--port', '9000'])).toBe(0)
    expect(await s.run(['off'])).toBe(0)
    expect(s.calls.some((c) => c.args.join(' ') === 'serve --https=443 --set-path=/ off')).toBe(true)
  })
  it('names the no-existing-handler failure', () => {
    expect(TS.diagnose('error: handler does not exist: /')).toBe('no-existing-handler')
  })
})

describe('R2-2 and R2-3', () => {
  it('R2-2: when the first check says other, serve is never called, even if the holder goes away before a second read', async () => {
    const calls: Call[] = []
    let reads = 0
    const inner = fakeTailscale(calls, { served: webConfig('http://127.0.0.1:3000') })
    const s = setup()
    s.deps.tailscale = async (args, t) => {
      if (args[0] === 'serve' && args[1] === 'status') reads++
      if (args[0] === 'serve' && args[1] === 'status' && reads > 1) return ok('{}') // the other route vanishes
      calls.push({ cmd: 'tailscale', args })
      return inner(args, t)
    }
    expect(await s.run(['install'])).toBe(1)
    expect(reads).toBe(1)
    expect(calls.some((c) => c.args[1] === '--bg')).toBe(false)
    expect(s.err.join('\n')).toMatch(/already published/)
  })
  it('R2-3: relay.env is read the way systemd does: spaces around = and a leading export', () => {
    const m = parseEnvFile('RELAY_BIND_HOST = 0.0.0.0\nexport PORT=1\n  export   RP_ID =x\n')
    expect([...m.keys()].sort()).toEqual(['PORT', 'RELAY_BIND_HOST', 'RP_ID'])
    expect(m.get('RELAY_BIND_HOST')).toBe('0.0.0.0')
    const d = mkdtempSync(join(tmpdir(), 'relay-env-'))
    dirs.push(d)
    const p = join(d, 'relay.env')
    writeFileSync(p, 'DATA_KEY=mine\nRELAY_BIND_HOST = 0.0.0.0\n', { mode: 0o600 })
    expect(() => ensureEnvFile(p)).toThrow(/RELAY_BIND_HOST/)
  })
})

describe('serve status on the right host', () => {
  it('R1-4: our port on another host name does not count as published', () => {
    const j = webConfig('http://127.0.0.1:8787', 'other.example-tailnet.ts.net')
    expect(TS.serveShowsPort(j, 8787, NAME)).toBe(false)
    expect(TS.serveShowsPort(webConfig('http://127.0.0.1:8787'), 8787, NAME)).toBe(true)
  })
})
