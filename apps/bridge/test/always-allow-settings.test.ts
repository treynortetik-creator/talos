// "Always allow" on a tool rule is enforced by Claude Code's own engine: the stored rules are written, as rule strings, into
// `permissions.allow` of the settings file of the session of their scope (Main's `--settings`, a thread worker's file), and nowhere else.
// The bridge never answers a call itself. These tests read the files the launch really writes.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { alwaysAllowRules, withoutGoneThreadRules, workerAlwaysRules } from '../src/always-rules.ts'
import { mainLaunchArgs, mainLaunchPath } from '../src/guards/main-launch.ts'
import { allowProblem, CHANNEL_TOOLS } from '../src/supervisor/worker-allow.ts'
import { fsProbe, stateFileAllowRules } from '../src/supervisor/worker-policy.ts'
import { buildWorkerSpec, validateSpec, type WorkerInputs, WorkerSpecRefused } from '../src/supervisor/worker-spec.ts'
import { grantToolRules, recordedWrite, Tripwire } from '../src/tripwire.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (prefix: string) => {
  const d = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), prefix)))
  dirs.push(d)
  return d
}
const at = '2026-11-29T10:00:00.000Z'
const entry = (tool: string, content: string, scope: string) => ({ tool, content, scope, added_at: at })
const MAIN_RULES = [entry('Bash', 'git status', 'main'), entry('Bash', 'npm test:*', 'main')]
const TRIP_RULES = [entry('Read', '//srv/app/**', 'trip'), entry('Bash', 'echo (hi)', 'trip')]
/** A write of config.json the bridge's own way (tripwire.ts recordedWrite): any config write, which grants nothing by itself. */
const bridgeWrite = (home: string, list: unknown[]) => {
  const file = join(home, 'config.json')
  recordedWrite(file, 'config', () => writeFileSync(file, JSON.stringify({ version: 1, always_allow_tools: list })))
}
/** The owner's Always tap on these rules: the list written and these rules granted (permission/always-tools.ts storeFromOwnerTap). */
const writeConfig = (home: string, list: unknown[]) => {
  bridgeWrite(home, list)
  grantToolRules(home, list as { tool: string; content: string; scope: string }[])
}
/** The same list written behind the bridge's back (an agent, a hand edit): not recorded. */
const editBehindBack = (home: string, list: unknown[]) =>
  writeFileSync(join(home, 'config.json'), JSON.stringify({ version: 1, always_allow_tools: list }))
/**
 * Claude Code 2.1.327's split of an --allowedTools value (its `Wu`, as read from the shipped binary): a `(` opens a rule's content and
 * the first `)` closes it, backslashes are not escapes; outside a content, spaces and commas split. Used to prove each value we pass is
 * read back as exactly one rule.
 */
function claudeFlagSplit(v: string): string[] {
  const out: string[] = []
  let cur = ''
  let inside = false
  for (const ch of v) {
    if (ch === '(') inside = true
    else if (ch === ')') inside = false
    if (!inside && (ch === ' ' || ch === ',')) {
      if (cur) out.push(cur)
      cur = ''
      continue
    }
    cur += ch
  }
  if (cur) out.push(cur)
  return out
}
const allowOf = (settings: Record<string, unknown>) => (settings.permissions as { allow?: string[] } | undefined)?.allow

describe('the rule strings of a scope, read from config.json when a session starts', () => {
  test('main gets the main rules, a thread gets its own, and neither gets the other’s', () => {
    const h = tmp('aas-')
    writeConfig(h, [...MAIN_RULES, ...TRIP_RULES])
    expect(alwaysAllowRules(h, 'main')).toEqual(['Bash(git status)', 'Bash(npm test:*)'])
    expect(workerAlwaysRules(h, 'trip')).toEqual(['Read(//srv/app/**)', 'Bash(echo \\(hi\\))'])
    expect(workerAlwaysRules(h, 'other')).toEqual([])
  })
  test('a thread whose id is `main` is never handed Main’s rules', () => {
    const h = tmp('aas-')
    writeConfig(h, MAIN_RULES)
    expect(workerAlwaysRules(h, 'main')).toEqual([])
  })
  test('a file that cannot be read, or has no list, gives no rules (the session asks)', () => {
    const h = tmp('aas-')
    expect(alwaysAllowRules(h, 'main')).toEqual([])
    writeFileSync(join(h, 'config.json'), '{not json')
    expect(alwaysAllowRules(h, 'main')).toEqual([])
    writeFileSync(join(h, 'config.json'), '{"always_allow_tools":"all"}')
    expect(alwaysAllowRules(h, 'main')).toEqual([])
  })
  test('an entry whose rule is not one Claude Code could have offered is never written', () => {
    const h = tmp('aas-')
    writeConfig(h, [entry('Bash', '*', 'main'), entry('Bash(rm', 'x', 'main'), entry('Bash', 'ls', 'main')])
    expect(alwaysAllowRules(h, 'main')).toEqual(['Bash(ls)'])
  })
})

describe('Main’s settings', () => {
  test('no stored rule: the launch is exactly what it was (no allow key at all)', () => {
    const h = tmp('aas-')
    writeConfig(h, [])
    const r = mainLaunchArgs(['--x'], h)
    expect(allowOf(JSON.parse(r.args[1] as string))).toBeUndefined()
    expect(JSON.parse(r.args[1] as string).permissions).toBeUndefined()
  })

  test('the settings text carries exactly the main rules, and none of a thread’s', () => {
    const h = tmp('aas-')
    writeConfig(h, [...MAIN_RULES, ...TRIP_RULES])
    const r = mainLaunchArgs(['--x', '--', 'hi'], h)
    expect(r.args[0]).toBe('--settings')
    expect(allowOf(JSON.parse(r.args[1] as string))).toEqual(['Bash(git status)', 'Bash(npm test:*)'])
    expect(r.args.slice(2)).toEqual(['--x', '--', 'hi'])
  })

  test('with the guards: the private launch file carries them beside the deny rules', () => {
    const h = tmp('aas-')
    mkdirSync(join(h, 'guards'))
    writeFileSync(join(h, 'guards', 'settings.json'), '{"permissions":{"deny":["Bash(rm:*)"]}}')
    writeConfig(h, [...MAIN_RULES, ...TRIP_RULES])
    mainLaunchArgs(['--x'], h)
    const o = JSON.parse(readFileSync(mainLaunchPath(h), 'utf8')) as {
      permissions: { allow: string[]; deny: string[] }
    }
    expect(o.permissions.allow).toEqual(['Bash(git status)', 'Bash(npm test:*)'])
    expect(o.permissions.deny).toContain('Bash(rm:*)') // the deny rules stay: in Claude Code a deny beats an allow
    // and the rules end with Nyx's tools, which no agent has until the owner adds them
    expect(o.permissions.deny.at(-1)).toBe('mcp__talos-nyx__*')
  })

  test('a single-`/` file rule (the project, as the session read it) stays out of the settings file, where it would mean that file’s folder; on the command line it goes in', () => {
    const h = tmp('aas-')
    writeConfig(h, [entry('Read', '/src/**', 'main'), entry('Read', '//srv/app/**', 'main')])
    const inFile = allowOf(JSON.parse(mainLaunchArgs([], h).args[1] as string))
    expect(inFile).toEqual(['Read(//srv/app/**)'])
    const r = mainLaunchArgs(['--settings', '/own.json'], h)
    const i = r.args.indexOf('--allowedTools')
    expect(r.args.slice(i + 1, i + 3)).toEqual(['Read(/src/**)', 'Read(//srv/app/**)'])
    writeConfig(h, [entry('Read', '/src/**', 'work')])
    expect(workerAlwaysRules(h, 'work')).toEqual([]) // a worker's rules only ever go in its file
  })

  test('the guards file cannot be read: the rules ride as flags there too, each one read back as itself', () => {
    const h = tmp('aas-')
    mkdirSync(join(h, 'guards'))
    writeFileSync(join(h, 'guards', 'settings.json'), '{not json')
    writeConfig(h, [entry('Bash', 'git status', 'main'), entry('Bash', 'x),Read,(y', 'main')])
    const r = mainLaunchArgs(['--x'], h)
    const i = r.args.indexOf('--allowedTools')
    expect(i).toBeGreaterThanOrEqual(0)
    const values: string[] = []
    for (let n = i + 1; n < r.args.length && !String(r.args[n]).startsWith('--'); n++) values.push(r.args[n] as string)
    expect(values).toEqual(['Bash(git status)'])
    for (const v of values) expect(claudeFlagSplit(v)).toEqual([v])
  })

  test('the owner’s own --settings stays whole; the rules ride as --allowedTools before it', () => {
    const h = tmp('aas-')
    writeConfig(h, MAIN_RULES)
    const r = mainLaunchArgs(['--x', '--settings', '/own.json', '--', 'hi'], h)
    const i = r.args.indexOf('--allowedTools')
    expect(r.args.slice(i, i + 3)).toEqual(['--allowedTools', 'Bash(git status)', 'Bash(npm test:*)'])
    expect(r.args[i + 3]).toBe('--disallowedTools') // an option ends the list
    expect(r.args.slice(r.args.indexOf('--settings'))).toEqual(['--settings', '/own.json', '--', 'hi'])
  })

  test('as flags, a rule whose content holds a bracket is left out: it could not read back as itself (Claude Code ends a rule at the first `)`)', () => {
    const h = tmp('aas-')
    writeConfig(h, [
      entry('Bash', 'git status', 'main'),
      entry('Bash', 'echo "a) Bash (b"', 'main'), // would split into a bare `Bash`: any command
      entry('Bash', 'x),Read,(y', 'main'), // would split into a bare `Read`
    ])
    const r = mainLaunchArgs(['--settings', '/own.json'], h)
    const i = r.args.indexOf('--allowedTools')
    const values: string[] = []
    for (let n = i + 1; n < r.args.length && !String(r.args[n]).startsWith('--'); n++) values.push(r.args[n] as string)
    expect(values).toEqual(['Bash(git status)'])
    // each value goes through a copy of Claude Code 2.1.327's own --allowedTools splitter and comes back as exactly one rule, itself
    for (const v of values) expect(claudeFlagSplit(v)).toEqual([v])
    // and the same splitter shows what the left-out ones would have become
    expect(claudeFlagSplit('Bash(echo "a\\) Bash \\(b")')).toContain('Bash')
  })

  test('entries added behind the bridge’s back never apply, to Main or to a worker; the owner’s own rules still do', () => {
    const h = tmp('aas-')
    writeConfig(h, MAIN_RULES)
    expect(alwaysAllowRules(h, 'main')).toHaveLength(2)
    editBehindBack(h, [...MAIN_RULES, entry('Bash', 'curl', 'main'), entry('Bash', 'rm -rf', 'work')])
    // the owner's own rules still apply; the entries added behind the bridge's back never do
    expect(alwaysAllowRules(h, 'main')).toEqual(['Bash(git status)', 'Bash(npm test:*)'])
    expect(workerAlwaysRules(h, 'work')).toEqual([])
    expect(allowOf(JSON.parse(mainLaunchArgs([], h).args[1] as string))).toEqual([
      'Bash(git status)',
      'Bash(npm test:*)',
    ])
  })

  test('the tripwire raising its notice does not grant an edited entry: only the owner’s own tap on that rule does', async () => {
    const h = tmp('aas-')
    writeConfig(h, MAIN_RULES)
    const alerts: string[] = []
    const wire = new Tripwire({ home: h, now: () => 1_000_000, alert: async (t) => void alerts.push(t) })
    await wire.check()
    const curl = entry('Bash', 'curl', 'main')
    editBehindBack(h, [...MAIN_RULES, curl])
    await wire.check() // the notice goes out, and the tripwire renews its own baseline...
    expect(alerts.length).toBeGreaterThan(0)
    expect(alwaysAllowRules(h, 'main')).toEqual(['Bash(git status)', 'Bash(npm test:*)']) // ...the granted rules stay, curl never
    await wire.check()
    expect(alwaysAllowRules(h, 'main')).not.toContain('Bash(curl)')
    grantToolRules(h, [curl]) // the owner taps Always on that very rule himself
    expect(alwaysAllowRules(h, 'main')).toContain('Bash(curl)')
  })

  test('a later write of config.json by the bridge (a reload, an unrelated change) carries an edited entry along but never grants it', () => {
    const h = tmp('aas-')
    writeConfig(h, MAIN_RULES)
    const curl = entry('Bash', 'curl', 'main')
    editBehindBack(h, [...MAIN_RULES, curl])
    bridgeWrite(h, [...MAIN_RULES, curl]) // e.g. reloadIfChanged rewriting what it loaded, or a thread rename
    expect(alwaysAllowRules(h, 'main')).toEqual(['Bash(git status)', 'Bash(npm test:*)'])
    // the owner taps Always on ANOTHER rule: only that one is granted, the carried-along entry still is not
    const ls = entry('Bash', 'ls', 'main')
    writeConfig(
      h,
      [...MAIN_RULES, curl, ls].filter((e) => e !== curl),
    )
    bridgeWrite(h, [...MAIN_RULES, curl, ls])
    expect(alwaysAllowRules(h, 'main')).toEqual(['Bash(git status)', 'Bash(npm test:*)', 'Bash(ls)'])
  })

  test('a removed rule is no longer granted: put back by hand later, it does not apply', () => {
    const h = tmp('aas-')
    writeConfig(h, MAIN_RULES)
    bridgeWrite(h, [MAIN_RULES[1]]) // the owner removes `git status` in Settings
    editBehindBack(h, MAIN_RULES) // and something puts it back
    expect(alwaysAllowRules(h, 'main')).toEqual(['Bash(npm test:*)'])
  })

  test('with tripwire.json gone, no rule applies until the owner taps Always on it again', () => {
    const h = tmp('aas-')
    writeConfig(h, MAIN_RULES)
    rmSync(join(h, 'tripwire.json'))
    expect(alwaysAllowRules(h, 'main')).toEqual([])
    writeConfig(h, MAIN_RULES)
    expect(alwaysAllowRules(h, 'main')).toHaveLength(2)
  })

  test('a rule removed from the list is gone from the next file written', () => {
    const h = tmp('aas-')
    writeConfig(h, MAIN_RULES)
    expect(allowOf(JSON.parse(mainLaunchArgs([], h).args[1] as string))).toHaveLength(2)
    writeConfig(h, [MAIN_RULES[1]])
    expect(allowOf(JSON.parse(mainLaunchArgs([], h).args[1] as string))).toEqual(['Bash(npm test:*)'])
    writeConfig(h, [])
    expect(allowOf(JSON.parse(mainLaunchArgs([], h).args[1] as string))).toBeUndefined()
  })
})

// a worker's spec refuses a Talos home on a file system that ignores letter case (a Mac's default temp folder): the probe is swapped, as
// fsProbe's own note says, so the spec is built here as it is on Linux
const realProbe = fsProbe.stat
beforeEach(() => {
  fsProbe.stat = () => null
})
afterEach(() => {
  fsProbe.stat = realProbe
})

describe('a thread worker’s settings', () => {
  function inputs(over: Partial<WorkerInputs> = {}): WorkerInputs {
    const root = tmp('aas-w-')
    const agentDir = join(root, 'agent')
    const talosHome = join(root, 'talos')
    mkdirSync(agentDir)
    mkdirSync(talosHome)
    return {
      threadId: 'trip',
      sessionId: '11111111-2222-3333-4444-555555555555',
      resume: false,
      claudePath: '/usr/bin/claude',
      permissionHook: {
        script: join(talosHome, 'workers', '_hook', 'permission-relay.py'),
        python: '/usr/bin/python3',
      },
      baseEnv: { PATH: '/usr/bin', HOME: '/home/alex' },
      talosHome,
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
      ...over,
    }
  }
  const trusted = (i: WorkerInputs, cwd: string, allow?: readonly string[]) => ({
    talosHome: i.talosHome,
    threadFence: true,
    main: i.main,
    claudePath: i.claudePath,
    cwd,
    mcp: null,
    settingSources: null,
    outsideAgentFolder: false,
    ...(allow ? { allow } : {}),
  })
  const settingsOf = (spec: { settingsJSON: string }) => JSON.parse(spec.settingsJSON) as Record<string, unknown>

  test('no stored rule: the file is exactly what it was', () => {
    const i = inputs()
    const spec = buildWorkerSpec(i)
    expect(allowOf(settingsOf(spec))).toEqual([...CHANNEL_TOOLS]) // the worker's two channel tools, nothing stored
    expect(buildWorkerSpec({ ...i, alwaysAllow: [] }).settingsJSON).toBe(spec.settingsJSON)
  })

  test('the file carries the thread’s rules as rule strings, and its deny rules stay', () => {
    const i = inputs({ alwaysAllow: ['Read(//srv/app/**)', 'Bash(echo \\(hi\\))'] })
    const spec = buildWorkerSpec(i)
    const s = settingsOf(spec) as { permissions: { allow: string[]; deny: string[] } }
    expect(s.permissions.allow).toEqual([...CHANNEL_TOOLS, 'Read(//srv/app/**)', 'Bash(echo \\(hi\\))'])
    expect(s.permissions.deny.length).toBeGreaterThan(0)
  })

  test('the thread-state rules and the stored rules sit side by side, once each', () => {
    const base = inputs()
    const i = {
      ...base,
      permissionHook: { ...base.permissionHook, state: {} },
      alwaysAllow: ['Bash(git status)'],
    }
    const spec = buildWorkerSpec(i)
    const allow = allowOf(settingsOf(spec)) ?? []
    for (const r of stateFileAllowRules(i.agentDir, 'trip')) expect(allow).toContain(r)
    expect(allow).toContain('Bash(git status)')
    expect(new Set(allow).size).toBe(allow.length)
  })

  test('validateSpec refuses a rule the supervisor did not write, and one it lost', () => {
    const i = inputs({ alwaysAllow: ['Bash(git status)'] })
    const spec = buildWorkerSpec(i)
    const want = [...CHANNEL_TOOLS, 'Bash(git status)']
    expect(() => validateSpec(spec, trusted(i, spec.cwd, want))).not.toThrow()
    const s = settingsOf(spec) as { permissions: { allow: string[] } }
    const widened = {
      ...spec,
      settingsJSON: JSON.stringify({
        ...s,
        permissions: { ...s.permissions, allow: [...s.permissions.allow, 'Bash(*)'] },
      }),
    }
    expect(() => validateSpec(widened, trusted(i, spec.cwd, want))).toThrow(WorkerSpecRefused)
    const lost = { ...spec, settingsJSON: JSON.stringify({ ...s, permissions: { ...s.permissions, allow: [] } }) }
    expect(() => validateSpec(lost, trusted(i, spec.cwd, want))).toThrow(WorkerSpecRefused)
    // a thread that has no stored rules cannot be given another thread's by a spec that carries them
    expect(() => validateSpec(spec, trusted(i, spec.cwd, []))).toThrow(WorkerSpecRefused)
  })

  test('allowProblem names the first rule that is not expected, or that is missing', () => {
    expect(allowProblem({ permissions: { allow: ['A(x)'] } }, ['A(x)'])).toBeNull()
    expect(allowProblem({}, [])).toBeNull()
    expect(allowProblem({ permissions: { allow: ['A(x)', 'B(y)'] } }, ['A(x)'])).toContain('B(y)')
    expect(allowProblem({ permissions: { allow: 'all' } }, [])).toContain('not a list')
  })
})

describe('a removed thread’s rules go with it', () => {
  const cfg = (threads: string[], list: unknown[]) =>
    ({ threads: threads.map((id) => ({ id })), always_allow_tools: list }) as never
  test('rules of a thread that is gone are dropped; main’s and the others’ stay', () => {
    const out = withoutGoneThreadRules(
      cfg(['general', 'trip'], [...MAIN_RULES, ...TRIP_RULES, entry('Bash', 'ls', 'old')]),
    )
    expect(out.always_allow_tools?.map((e) => e.scope)).toEqual(['main', 'main', 'trip', 'trip'])
    expect(withoutGoneThreadRules(cfg(['general'], TRIP_RULES)).always_allow_tools).toEqual([])
  })
})
