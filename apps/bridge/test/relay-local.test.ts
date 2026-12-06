// `talos-app relay-local` and the tailscale serve helpers, with a FAKE tailscale and a FAKE systemctl (never the real ones).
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
import { loadEnv as loadRelayEnv } from '../../relay/src/env.ts'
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
import {
  cmdRelayLocal,
  ensureEnvFile,
  newVapidKeys,
  parseEnvFile,
  type RelayLocalDeps,
  relayUnit,
  UNIT_NAME,
  wslSystemdProblem,
} from '../src/relay-local.ts'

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
const fakeSystemctl = (calls: Call[], fail?: string) => async (args: readonly string[]) => {
  calls.push({ cmd: 'systemctl', args })
  return {
    code: args[0] === fail ? 1 : 0,
    stdout: args[0] === 'is-active' ? 'active\n' : '',
    stderr: 'tskey-auth-SECRET',
  }
}

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function setup(
  o: {
    ts?: TsOpts
    failCtl?: string
    proc?: string
    pid1?: string
    healthy?: boolean
    live?: boolean
    noDist?: boolean
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'relay-local-'))
  dirs.push(root)
  const calls: Call[] = []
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
    tailscale: fakeTailscale(calls, o.ts),
    systemctl: fakeSystemctl(calls, o.failCtl),
    health: async () => o.healthy ?? true,
    isLive: async () => o.live ?? true,
    node,
    relayDir,
    webDir,
    unitDir: join(root, 'units'),
    procVersion: () => o.proc ?? 'Linux version 6.1 (gcc)',
    pid1: () => o.pid1 ?? 'systemd\n',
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
  const env = { home: join(root, 'home') } as BridgeEnv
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

describe('the unit text', () => {
  const input = {
    node: '/usr/bin/node',
    relayDir: '/opt/talos app/100%/apps/relay',
    webDir: '/w',
    dataDir: '/home/alex/.talos/relay-local/data',
    envFile: '/home/alex/.talos/relay-local/relay.env',
    port: 8787,
    name: NAME,
  }
  const unit = relayUnit(input)
  it('R1-1: paths are not quoted where systemd does not unquote them; % doubled; Environment uses the quoted VAR=value form', () => {
    expect(unit).toContain('WorkingDirectory=/opt/talos app/100%%/apps/relay\n')
    expect(unit).toContain('EnvironmentFile=/home/alex/.talos/relay-local/relay.env\n')
    expect(unit).toContain('Environment="DATA_DIR=/home/alex/.talos/relay-local/data"')
    expect(unit).toContain(`Environment="PUBLIC_ORIGIN=https://${NAME}"`)
    expect(unit).toContain(`Environment="RP_ID=${NAME}"`)
    expect(unit).toContain('Environment="PORT=8787"')
    // $ means nothing in Environment= (not doubled there); in ExecStart it is doubled
    const dollar = relayUnit({ ...input, webDir: '/w/$HOME', relayDir: '/x/$HOME' })
    expect(dollar).toContain('Environment="TALOS_WEB_DIR=/w/$HOME"')
    expect(dollar).toContain('"/x/$$HOME/dist/index.js"')
    expect(dollar).toContain('WorkingDirectory=/x/$HOME\n')
  })
  it('restarts always, binds loopback, ignores X-Real-IP, sets the push subject, keeps keys out of the unit', () => {
    expect(unit).toContain('Restart=always')
    expect(unit).toContain('Environment="RELAY_BIND_HOST=127.0.0.1"')
    expect(unit).toContain('Environment="IGNORE_X_REAL_IP=1"')
    expect(unit).toContain(`Environment="VAPID_SUBJECT=https://${NAME}"`)
    expect(unit).toContain('WantedBy=default.target')
    expect(unit).not.toMatch(/^(DATA_KEY|VAPID_(PUBLIC|PRIVATE))/m)
  })
  it('R1-1: refuses a newline (or other control character) in any value, and a name that is not a tailnet name', () => {
    for (const k of ['node', 'relayDir', 'webDir', 'dataDir', 'envFile'] as const)
      expect(() => relayUnit({ ...input, [k]: '/a\nExecStartPre=/bin/evil' }), k).toThrow()
    expect(() => relayUnit({ ...input, name: 'relay.example.com' })).toThrow()
    expect(() => relayUnit({ ...input, name: `${NAME}\nX=1` })).toThrow()
  })
  it('R1-1: systemd-analyze verify accepts the unit (when systemd-analyze is on PATH)', () => {
    const exe = Bun.which('systemd-analyze')
    if (exe === null) return
    const d = mkdtempSync(join(tmpdir(), 'relay-verify-'))
    dirs.push(d)
    const relayDir = join(d, 'a dir', 'relay')
    mkdirSync(join(relayDir, 'dist'), { recursive: true })
    writeFileSync(join(relayDir, 'dist', 'index.js'), '')
    const envFile = join(d, 'relay.env')
    writeFileSync(envFile, 'DATA_KEY=x\n', { mode: 0o600 })
    const path = join(d, 'talos-relay-local.service')
    writeFileSync(
      path,
      relayUnit({ ...input, node: process.execPath, relayDir, envFile, dataDir: join(d, 'data'), webDir: d }),
    )
    const r = Bun.spawnSync([exe, '--user', 'verify', path], { stdout: 'pipe', stderr: 'pipe' })
    expect(r.stderr.toString() + r.stdout.toString()).not.toMatch(/not absolute|Failed to|Invalid|error/i)
    expect(r.exitCode).toBe(0)
  })
  it('R1-2: the env file and the unit together load in the relay (production needs VAPID_SUBJECT)', () => {
    const d = mkdtempSync(join(tmpdir(), 'relay-envload-'))
    dirs.push(d)
    const envFile = join(d, 'relay.env')
    ensureEnvFile(envFile)
    const vars: Record<string, string> = {}
    for (const m of unit.matchAll(/^Environment="([A-Z_]+)=(.*)"$/gm)) vars[m[1] as string] = m[2] as string
    for (const l of readFileSync(envFile, 'utf8').split('\n')) {
      const k = /^([A-Z_]+)=(.*)$/.exec(l)
      if (k) vars[k[1] as string] = k[2] as string
    }
    expect(vars.NODE_ENV).toBe('production')
    const loaded = loadRelayEnv(vars)
    expect(loaded.PUBLIC_ORIGIN).toBe(`https://${NAME}`)
    expect(loaded.VAPID_SUBJECT).toBe(`https://${NAME}`)
    expect(loaded.IGNORE_X_REAL_IP).toBe(true)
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
    expect(s.calls.some((c) => c.cmd === 'systemctl' || c.args.includes('--bg'))).toBe(false)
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
    expect(await s.run(['status'])).toBe(0)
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
  it('writes the unit, then daemon-reload, enable, then serve; prints the name', async () => {
    const s = setup()
    expect(await s.run(['install'])).toBe(0)
    const order = s.calls.map((c) => `${c.cmd} ${c.args.slice(0, 2).join(' ')}`)
    const i = (p: string) => order.findIndex((x) => x.startsWith(p))
    expect(i('systemctl daemon-reload')).toBeGreaterThanOrEqual(0)
    expect(i('systemctl daemon-reload')).toBeLessThan(i('systemctl enable --now'))
    expect(i('systemctl enable --now')).toBeLessThan(i('tailscale serve --bg'))
    expect(existsSync(join(s.deps.unitDir, UNIT_NAME))).toBe(true)
    expect(s.out.join('\n')).toContain(`https://${NAME}`)
    expect(statSync(join(s.env.home, 'relay-local', 'relay.env')).mode & 0o777).toBe(0o600)
  })
  it('is safe to run again: same keys, and R1-7 it always restarts the service (an update changes the code, not the unit)', async () => {
    const s = setup()
    await s.run(['install'])
    const keys = readFileSync(join(s.env.home, 'relay-local', 'relay.env'), 'utf8')
    s.calls.length = 0
    expect(await s.run(['install'])).toBe(0)
    expect(readFileSync(join(s.env.home, 'relay-local', 'relay.env'), 'utf8')).toBe(keys)
    expect(s.calls.some((c) => c.cmd === 'systemctl' && c.args[0] === 'restart')).toBe(true)
  })
  it('R1-3: refuses, before writing anything, when node, the built relay or the built web app is missing', async () => {
    for (const miss of ['node', 'dist', 'web'] as const) {
      const s = setup()
      if (miss === 'node') rmSync(s.deps.node)
      if (miss === 'dist') rmSync(join(s.deps.relayDir, 'dist'), { recursive: true })
      if (miss === 'web') rmSync(s.deps.webDir, { recursive: true })
      expect(await s.run(['install']), miss).toBe(1)
      expect(existsSync(join(s.deps.unitDir, UNIT_NAME)), miss).toBe(false)
      expect(s.calls.length, miss).toBe(0)
    }
  })
  it('R1-3: waits (up to about 90 s) for /healthz, and runs serve only when the relay answers', async () => {
    const s = setup({ healthy: false })
    expect(await s.run(['install'])).toBe(1)
    expect(s.clock()).toBeGreaterThanOrEqual(89_000)
    expect(s.clock()).toBeLessThanOrEqual(95_000)
    expect(s.calls.some((c) => c.cmd === 'tailscale' && c.args[0] === 'serve' && c.args[1] === '--bg')).toBe(false)
    expect(s.err.join('\n')).toMatch(/did not answer on 127\.0\.0\.1:8787 within 90 seconds/)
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
  it('R1-8: a relay.env that overrides the bind host stops the install before anything starts', async () => {
    const s = setup()
    mkdirSync(join(s.env.home, 'relay-local'), { recursive: true })
    writeFileSync(join(s.env.home, 'relay-local', 'relay.env'), 'DATA_KEY=mine\nRELAY_BIND_HOST=0.0.0.0\n', {
      mode: 0o600,
    })
    expect(await s.run(['install'])).toBe(1)
    expect(s.calls.some((c) => c.cmd === 'systemctl')).toBe(false)
  })
  it('R1-5: install refuses (and starts nothing) when relay.sqlite exists but the key file is gone', async () => {
    const s = setup()
    mkdirSync(join(s.env.home, 'relay-local', 'data'), { recursive: true })
    writeFileSync(join(s.env.home, 'relay-local', 'data', 'relay.sqlite'), 'x')
    expect(await s.run(['install'])).toBe(1)
    expect(s.err.join('\n')).toContain('DATA_KEY')
    expect(s.calls.some((c) => c.cmd === 'systemctl')).toBe(false)
  })
  it('install does not accept --name (the name comes from Tailscale)', async () => {
    const s = setup()
    expect(await s.run(['install', '--name', NAME])).toBe(2)
    expect(s.calls).toEqual([])
  })
  it('does not call serve when the unit fails to start', async () => {
    const s = setup({ failCtl: 'enable' })
    expect(await s.run(['install'])).toBe(1)
    expect(s.calls.some((c) => c.cmd === 'tailscale' && c.args[1] === '--bg')).toBe(false)
    expect(s.err.join('\n')).not.toContain('tskey')
  })
  it('writes nothing when Tailscale refuses first', async () => {
    const s = setup({ ts: { status: ok(status({ state: 'NeedsLogin' })) } })
    expect(await s.run(['install'])).toBe(1)
    expect(s.calls.some((c) => c.cmd === 'systemctl')).toBe(false)
    expect(existsSync(join(s.deps.unitDir, UNIT_NAME))).toBe(false)
  })
  it('on WSL without systemd says so, with the wsl.conf line', async () => {
    const s = setup({ proc: 'Linux version 5.15-microsoft-standard-WSL2', pid1: 'init\n' })
    expect(await s.run(['install'])).toBe(1)
    expect(s.err.join('\n')).toContain('systemd=true')
    expect(s.err.join('\n')).toContain('/etc/wsl.conf')
    expect(s.calls).toEqual([])
    expect(wslSystemdProblem('Linux version 5.15-microsoft', 'systemd\n')).toBeUndefined()
    expect(wslSystemdProblem('Linux version 6.1', 'init')).toBeUndefined()
  })
})

describe('unit and status commands', () => {
  it('unit prints the unit for this machine name without touching systemctl', async () => {
    const s = setup()
    expect(await s.run(['unit'])).toBe(0)
    expect(s.out.join('\n')).toContain(`Environment="PUBLIC_ORIGIN=https://${NAME}"`)
    expect(s.calls.some((c) => c.cmd === 'systemctl')).toBe(false)
  })
  it('status reports service, healthz, publication and the name', async () => {
    const s = setup()
    expect(await s.run(['status'])).toBe(0)
    const t = s.out.join('\n')
    expect(t).toContain('service: active')
    expect(t).toContain('healthz on 127.0.0.1:8787: ok')
    expect(t).toContain('published by tailscale serve: no')
    expect(t).toContain(`name: https://${NAME}`)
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
    expect(await s.run(['off'])).toBe(1)
    expect(s.calls.some((c) => c.args.at(-1) === 'off')).toBe(false)
  })
  it("R2-1: a stopped other app's route (a dead holder) is left alone, not removed", async () => {
    const s = setup({ ts: { served: webConfig('http://127.0.0.1:3000') }, live: false })
    expect(await s.run(['off'])).toBe(1)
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
