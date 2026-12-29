import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeClock } from '@talos-app/testkit'
import { runCli } from '../src/cli.ts'
import { paths } from '../src/config.ts'
import { ConfigFile, parseConfig } from '../src/config-file.ts'
import { type McpEntry, mcpEntry, mergeMcpConfig } from '../src/mcp-config.ts'
import { readSupervisorConfig } from '../src/supervisor/main-config.ts'
import { noticeOutbox } from '../src/supervisor/notice-outbox.ts'
import { postSystemFrame, postSystemRow, systemRowFrame } from '../src/system-post.ts'
import { type Harness, startHarness, tempHome, writeKit } from './helpers.ts'
import { readyClaude } from './ready-claude.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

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
      now: () => Date.now(),
    },
  }
}
const mode = (p: string) => statSync(p).mode & 0o777

describe('talos-app init', () => {
  const initArgs = ['init', '--relay-url', 'https://relay.example.com']
  test('creates the home (0700), key (0600), config.json from the example and bridge.env, and prints BRIDGE_PUBKEY', async () => {
    const home = join(tempHome(), 'app')
    const { out, err, io } = cliIO()
    expect(await runCli(['init', '--relay-url', 'https://relay.example.com/'], io, { TALOS_APP_HOME: home })).toBe(0)
    expect(err).toEqual([])
    const p = paths(home)
    expect(mode(home)).toBe(0o700)
    for (const d of [p.media, p.approved, p.enrollPending]) expect(mode(d)).toBe(0o700)
    expect(mode(p.bridgeKey)).toBe(0o600)
    expect(mode(p.configJson)).toBe(0o600)
    expect(mode(p.envFile)).toBe(0o600)
    const key = JSON.parse(readFileSync(p.bridgeKey, 'utf8'))
    expect(out).toContain(`BRIDGE_PUBKEY=${key.public}`)
    expect(key.public).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const cfg = parseConfig(JSON.parse(readFileSync(p.configJson, 'utf8')))
    expect(cfg.ok).toBe(true)
    expect(readFileSync(p.envFile, 'utf8')).toBe('TALOS_APP_RELAY_URL=https://relay.example.com\n')
  })

  test('init never flips a saved permission_relay false, and a saved file with no key loads as false', async () => {
    const home = join(tempHome(), 'app')
    const init = () => runCli(initArgs, cliIO().io, { TALOS_APP_HOME: home })
    expect(await init()).toBe(0)
    const p = paths(home)
    const saved = JSON.parse(readFileSync(p.configJson, 'utf8'))
    expect(saved.permission_relay).toBe(true)
    writeFileSync(p.configJson, JSON.stringify({ ...saved, permission_relay: false }))
    expect(await init()).toBe(0)
    const kept = JSON.parse(readFileSync(p.configJson, 'utf8'))
    expect(kept.permission_relay).toBe(false)
    expect(new ConfigFile(p.configJson).load().permission_relay).toBe(false)
    const { permission_relay: _gone, ...noKey } = kept
    writeFileSync(p.configJson, JSON.stringify(noKey))
    expect(new ConfigFile(p.configJson).load().permission_relay).toBe(false)
  })

  // #301: a new install starts Main and threads on the SDK (sdk_default in the new config.json)
  describe('sdk_default on a new install', () => {
    const settings = (home: string) => writeFileSync(join(home, 'supervisor.json'), JSON.stringify({ agent_dir: home }))

    test('a config.json that is already there is never changed, and without the key Main stays on the CLI', async () => {
      const home = join(tempHome(), 'app')
      expect(await runCli(initArgs, cliIO().io, { TALOS_APP_HOME: home })).toBe(0)
      const p = paths(home)
      const { sdk_default: _gone, ...noKey } = JSON.parse(readFileSync(p.configJson, 'utf8'))
      writeFileSync(p.configJson, JSON.stringify(noKey))
      const before = readFileSync(p.configJson, 'utf8')
      expect(await runCli(initArgs, cliIO().io, { TALOS_APP_HOME: home })).toBe(0)
      expect(readFileSync(p.configJson, 'utf8')).toBe(before)
      settings(home)
      expect(readSupervisorConfig(home, home, undefined, () => {})).toMatchObject({ runtime: 'cli' })
    })

    test('a supervisor.json already there means an upgrade: a config.json made now carries no sdk_default', async () => {
      const home = join(tempHome(), 'app')
      mkdirSync(home, { recursive: true })
      settings(home)
      expect(await runCli(initArgs, cliIO().io, { TALOS_APP_HOME: home })).toBe(0)
      expect(JSON.parse(readFileSync(paths(home).configJson, 'utf8'))).not.toHaveProperty('sdk_default')
      expect(readSupervisorConfig(home, home, undefined, () => {})).toMatchObject({ runtime: 'cli' })
    })
  })

  test('a second run keeps the key and config, updates the relay URL and keeps other bridge.env lines', async () => {
    const home = join(tempHome(), 'app')
    const first = cliIO()
    await runCli(['init', '--relay-url', 'https://one.example.com'], first.io, { TALOS_APP_HOME: home })
    const p = paths(home)
    writeFileSync(p.envFile, `${readFileSync(p.envFile, 'utf8')}TALOS_APP_TTS_TIMEOUT_S=60\n`)
    const keyBefore = readFileSync(p.bridgeKey, 'utf8')
    const cfgBefore = readFileSync(p.configJson, 'utf8')
    const second = cliIO()
    expect(await runCli(['init', '--relay-url', 'https://two.example.com'], second.io, { TALOS_APP_HOME: home })).toBe(
      0,
    )
    expect(readFileSync(p.bridgeKey, 'utf8')).toBe(keyBefore)
    expect(readFileSync(p.configJson, 'utf8')).toBe(cfgBefore)
    expect(readFileSync(p.envFile, 'utf8')).toBe(
      'TALOS_APP_TTS_TIMEOUT_S=60\nTALOS_APP_RELAY_URL=https://two.example.com\n',
    )
  })
})

describe('talos-app post, digest, status, doctor', () => {
  const env = (hh: Harness) => ({ TALOS_APP_HOME: hh.home, TALOS_APP_RELAY_URL: hh.relay.httpUrl })

  // the supervisor's phone line when Main crash-loops: config.json may be the very thing that is damaged (sandbox #3)
  test('a system row goes out with only bridge.env and the key, even when config.json is damaged; the CLI has no way to one', async () => {
    h = await startHarness({ startBridge: false })
    writeFileSync(paths(h.home).configJson, '{"threads": [')
    const id = await postSystemRow(env(h), 'inbox', 'Main stopped')
    const f = await h.relay.expectFrame('reply', (r) => r.message.text === 'Main stopped', { direction: 'from_bridge' })
    expect(f.message.id).toBe(id)
    expect(f.message.author).toBe('system')
    expect(f.message.thread_id).toBe('inbox')
    const bad = cliIO()
    expect(await runCli(['post', '--system', 'inbox', 'x'], bad.io, env(h))).toBe(1)
  })

  // #2090: the supervisor's line is sent again after a DNS failure and after an answer that never came back; the relay keeps one
  test('a system row sent again after a DNS failure and a lost answer is held once by the relay, under one message id', async () => {
    h = await startHarness({ startBridge: false })
    const realFetch = globalThis.fetch
    let calls = 0
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      calls++
      if (calls === 1) throw Object.assign(new Error('getaddrinfo EAI_AGAIN relay.example.com'), { code: 'EAI_AGAIN' })
      const res = await realFetch(input, init)
      await res.clone().arrayBuffer()
      // the relay stored the line, but the answer is lost on the way back
      if (calls === 2) throw new Error('socket hang up')
      return res
    }) as typeof fetch
    const clock = fakeClock('2026-03-02T10:00:00.000Z')
    const posts: Array<Promise<unknown>> = []
    const outbox = noticeOutbox<ReturnType<typeof systemRowFrame>>({
      clock,
      post: (frame) => {
        const p = postSystemFrame(env(h as Harness), frame, fetchFn)
        posts.push(p)
        return p
      },
      mainRunning: () => false,
      audit: () => {},
    })
    const frame = systemRowFrame('inbox', 'Main could not start', clock.now())
    outbox.send({ bound: 'stop', thread: 'inbox', text: 'Main could not start', frame })
    const settle = async () => {
      await Promise.allSettled(posts)
      for (let i = 0; i < 30; i++) await Promise.resolve()
    }
    await settle()
    clock.advance(5000)
    await settle()
    clock.advance(10_000)
    await settle()
    expect(outbox.size()).toBe(0)
    const held = h.relay.frames.filter(
      (r) => r.direction === 'to_app' && r.frame.type === 'reply' && r.frame.message.id === frame.message.id,
    )
    expect(held).toHaveLength(1)
  })

  test('digest prints the relay digest inside the untrusted wrapper', async () => {
    h = await startHarness({ startBridge: false, cliStub: true })
    const { out, io } = cliIO()
    expect(await runCli(['digest', '--since', '2026-10-28T00:00:00.000Z'], io, env(h))).toBe(0)
    const text = out.join('\n')
    expect(text).toMatch(/<<<EXTERNAL_UNTRUSTED_CONTENT id="[0-9a-f]{16}">>>/)
  })

  test('doctor passes on a healthy setup and fails on a world-readable key or a missing .mcp.json entry', async () => {
    h = await startHarness({ startBridge: false })
    const agent = writeKit(mkdtempSync(join(tmpdir(), 'talos-agent-')))
    const inst = cliIO()
    await runCli(['install-mcp', '--agent-dir', agent], inst.io, env(h))
    const ok = cliIO()
    expect(await runCli(['doctor', '--agent-dir', agent], ok.io, env(h), { readReadiness: readyClaude })).toBe(0)
    const { chmodSync } = await import('node:fs')
    chmodSync(paths(h.home).bridgeKey, 0o644)
    const bad = cliIO()
    expect(await runCli(['doctor', '--agent-dir', agent], bad.io, env(h), { readReadiness: readyClaude })).toBe(1)
    chmodSync(paths(h.home).bridgeKey, 0o600)
    const { rmSync, writeFileSync } = await import('node:fs')
    rmSync(paths(h.home).devicesJson)
    writeFileSync(paths(h.home).devicesJson, '{not json', { mode: 0o600 })
    const corrupt = cliIO()
    expect(await runCli(['doctor', '--agent-dir', agent], corrupt.io, env(h), { readReadiness: readyClaude })).toBe(1)
    writeFileSync(paths(h.home).devicesJson, '{"version":1,"devices":[]}')
    chmodSync(paths(h.home).devicesJson, 0o644)
    const perm = cliIO()
    expect(await runCli(['doctor', '--agent-dir', agent], perm.io, env(h), { readReadiness: readyClaude })).toBe(1)
    rmSync(paths(h.home).devicesJson)
    const empty = writeKit(mkdtempSync(join(tmpdir(), 'talos-agent-')))
    const none = cliIO()
    expect(await runCli(['doctor', '--agent-dir', empty], none.io, env(h), { readReadiness: readyClaude })).toBe(1)
  })
})

describe('.mcp.json merge', () => {
  test('merge keeps env keys the owner added to the talos-app entry and sets only the ones Talos owns', () => {
    const existing = {
      mcpServers: {
        'talos-app': {
          command: 'bun',
          args: ['old'],
          env: { TALOS_APP_HOME: '/stale', EXTRA_FLAG: 'on', HTTPS_PROXY: 'http://proxy.example.com:8080' },
        },
      },
    }
    const next = mcpEntry(
      '/opt/talos-app/apps/bridge',
      '/home/user/.config/talos/app',
      '/home/alex/agent',
      '/opt/bun/bin/bun',
    )
    const { config, changed } = mergeMcpConfig(existing, next)
    const got = (config.mcpServers as Record<string, McpEntry>)['talos-app']
    expect(changed).toBe(true)
    expect(got.args).toEqual(next.args)
    expect(got.env).toEqual({
      TALOS_APP_HOME: '/home/user/.config/talos/app',
      TALOS_AGENT_DIR: '/home/alex/agent',
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
      EXTRA_FLAG: 'on',
      HTTPS_PROXY: 'http://proxy.example.com:8080',
    })
    // a second run with the extras in place changes nothing
    expect(mergeMcpConfig(config, next).changed).toBe(false)
  })

  test('install-mcp refuses to overwrite an invalid .mcp.json and --dry-run writes nothing', async () => {
    const agent = mkdtempSync(join(tmpdir(), 'talos-agent-'))
    writeFileSync(join(agent, '.mcp.json'), '{ not json')
    const a = cliIO()
    expect(await runCli(['install-mcp', '--agent-dir', agent], a.io, { TALOS_APP_HOME: tempHome() })).toBe(1)
    expect(readFileSync(join(agent, '.mcp.json'), 'utf8')).toBe('{ not json')
    const fresh = mkdtempSync(join(tmpdir(), 'talos-agent-'))
    const b = cliIO()
    expect(await runCli(['install-mcp', '--agent-dir', fresh, '--dry-run'], b.io, { TALOS_APP_HOME: tempHome() })).toBe(
      0,
    )
    expect(existsSync(join(fresh, '.mcp.json'))).toBe(false)
  })
})
