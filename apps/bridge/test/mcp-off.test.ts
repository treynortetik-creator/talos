// `/mcp disable <name>` survives a restart (mcp-off.ts): the list is read at Main's launch and at a thread's, and unioned with the
// always-denied servers. A bad file never stops a launch and never denies more than its valid names.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MCP_ALWAYS_DENIED } from '@talos-app/protocol'
import { guardsFile, mainLaunchArgs } from '../src/guards/main-launch.ts'
import { MCP_OFF_MAX_NAME, mcpOffPath, readMcpOff, setMcpOff } from '../src/mcp-off.ts'
import { fsProbe } from '../src/supervisor/worker-policy.ts'
import { buildWorkerSpec, type WorkerInputs } from '../src/supervisor/worker-spec.ts'

// macOS's tmpdir folds case, so buildWorkerSpec would refuse it as the Talos home (unsafe_talos_home): as in
// always-allow-settings.test.ts, the spec is built here as it is on Linux
const realProbe = fsProbe.stat
beforeEach(() => {
  fsProbe.stat = () => null
})
const dirs: string[] = []
afterEach(() => {
  fsProbe.stat = realProbe
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const home = () => {
  const d = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'mcp-off-')))
  dirs.push(d)
  return d
}
const quiet = () => undefined
const names = (settings: Record<string, unknown>) =>
  (settings.deniedMcpServers as Array<{ serverName: string }>).map((d) => d.serverName)

/** Main's launch settings, as the next start would build them (the guards installed, so they are in a file). */
function mainDenied(h: string): string[] {
  mkdirSync(join(h, 'guards'), { recursive: true })
  writeFileSync(guardsFile(h), '{}')
  const r = mainLaunchArgs(['--x'], h, { writableRoots: [], claudeDir: join(h, 'cd'), userHome: h })
  expect(r.refusal).toBeUndefined()
  const v = r.args[r.args.indexOf('--settings') + 1] as string
  const text = v.startsWith('{') ? v : require('node:fs').readFileSync(v, 'utf8')
  return names(JSON.parse(text))
}

function workerDenied(h: string): string[] {
  const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'mcp-off-w-')))
  dirs.push(root)
  const agentDir = join(root, 'agent')
  mkdirSync(agentDir)
  const i: WorkerInputs = {
    threadId: 'trip',
    sessionId: '11111111-2222-3333-4444-555555555555',
    resume: false,
    claudePath: '/usr/bin/claude',
    permissionHook: { script: join(h, 'workers', '_hook', 'permission-relay.py'), python: '/usr/bin/python3' },
    baseEnv: { PATH: '/usr/bin', HOME: '/home/alex' },
    talosHome: h,
    agentDir,
    cwd: null,
    parentCwd: null,
    model: 'inherit',
    effort: null,
    nonce: 'ab'.repeat(16),
    permissionFlag: null,
    preamble: null,
    mcpConfigPath: null,
    main: { permissionArgs: [], defaultMode: null, mcpServers: [], denyRules: [] },
  }
  return names(JSON.parse(buildWorkerSpec(i).settingsJSON))
}

describe.each([
  ['Main', mainDenied],
  ['a thread', workerDenied],
])('%s launch', (_n, denied) => {
  test('disable x, then a rebuild (the restart): x is denied and the always-denied ones still are; enable x, rebuild: x is gone', () => {
    const h = home()
    expect(denied(h)).not.toContain('files')
    setMcpOff(h, 'files', true, quiet)
    const after = denied(h)
    expect(after).toContain('files')
    for (const n of MCP_ALWAYS_DENIED) expect(after).toContain(n)
    setMcpOff(h, 'files', false, quiet)
    const back = denied(h)
    expect(back).not.toContain('files')
    for (const n of MCP_ALWAYS_DENIED) expect(back).toContain(n)
  })

  test('a list that names an always-denied server cannot enable it, and it is there once', () => {
    const h = home()
    setMcpOff(h, 'computer-use', true, quiet)
    setMcpOff(h, 'computer-use', false, quiet)
    expect(denied(h).filter((n) => n === 'computer-use')).toHaveLength(1)
  })

  test.each([
    ['not JSON', '{nope'],
    ['an array', '["files"]'],
    ['no list', '{"mcp_off":"files"}'],
    ['bigger than the cap', `{"mcp_off":["files"],"pad":"${'x'.repeat(20_000)}"}`],
  ])('a corrupt list file (%s): the launch works and nothing extra is denied', (_w, text) => {
    const h = home()
    writeFileSync(mcpOffPath(h), text)
    const out = denied(h)
    expect(out).toEqual([...MCP_ALWAYS_DENIED])
  })

  test('bad names in the list are dropped, the valid ones are denied once', () => {
    const h = home()
    const bad = ['a"b', 'x'.repeat(MCP_OFF_MAX_NAME + 1), '', ' lead', 'tab\tname', 7, null, 'a\nb', '../x']
    writeFileSync(mcpOffPath(h), JSON.stringify({ mcp_off: ['files', ...bad, 'claude.ai Gmail', 'files'] }))
    const out = denied(h)
    expect(out.filter((n) => n === 'files')).toHaveLength(1)
    expect(out).toContain('claude.ai Gmail')
    expect(out).toHaveLength(MCP_ALWAYS_DENIED.length + 2)
  })
})

describe('plugin and long server names (#1656)', () => {
  test('plugin:x:y and an 80-character name are kept and read back', () => {
    const h = home()
    const long = `claude.ai ${'A'.repeat(MCP_OFF_MAX_NAME - 10)}`
    setMcpOff(h, 'plugin:github:github', true, quiet)
    setMcpOff(h, long, true, quiet)
    expect(readMcpOff(h, quiet)).toEqual(['plugin:github:github', long])
    setMcpOff(h, 'plugin:github:github', false, quiet)
    expect(readMcpOff(h, quiet)).toEqual([long])
  })
})

describe('the list file', () => {
  test('a corrupt file logs exactly one line and reads as nothing', () => {
    const h = home()
    writeFileSync(mcpOffPath(h), '{nope')
    const lines: string[] = []
    expect(readMcpOff(h, (l) => lines.push(l))).toEqual([])
    expect(lines).toHaveLength(1)
  })

  test('a missing file is nothing and says nothing', () => {
    const lines: string[] = []
    expect(readMcpOff(home(), (l) => lines.push(l))).toEqual([])
    expect(lines).toEqual([])
  })

  test('writing is atomic: no temp file is left, the mode is 0600, and an invalid name is refused without a write', () => {
    const h = home()
    setMcpOff(h, 'a', true, quiet)
    setMcpOff(h, 'a', true, quiet)
    setMcpOff(h, 'b', true, quiet)
    expect(readMcpOff(h, quiet)).toEqual(['a', 'b'])
    expect(readdirSync(h)).toEqual(['mcp-off.json'])
    expect(require('node:fs').statSync(mcpOffPath(h)).mode & 0o777).toBe(0o600)
    expect(() => setMcpOff(h, 'a"b', true, quiet)).toThrow()
    expect(readMcpOff(h, quiet)).toEqual(['a', 'b'])
  })
})
