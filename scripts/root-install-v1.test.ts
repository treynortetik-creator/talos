// The root ./install.sh on an agent folder from kit 1.x with no .talos-version: it is carried onto this kit with the existing tools
// (kit/scripts/upgrade.sh, kit/scripts/settings-merge.py, talos-app adopt): the plan by default, the change only with --apply. The folder
// is scripts/v1-agent-fixture.sh (the kit 1.x copy layout) in a sandbox HOME, made once and put back from a copy for every test.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { cachedSandbox, printedPath, REPO, run, type Sandbox, treeHash } from './root-install-harness.ts'

vi.setConfig({ testTimeout: scaled(180_000), hookTimeout: scaled(90_000) }) // whole installs, some tests run four

const KIT = join(REPO, 'kit')
/** The file the installer keeps in the folder while a carry is under way (written first, removed last). */
const CARRY = '.talos-carry'
// The owner's own files: every one must be byte-for-byte the same after --apply.
const OWNER = [
  'CLAUDE.md',
  'memory/STATE.md',
  'memory/HANDOFF.md',
  'memory/2026-08-30.md',
  'wiki/me.md',
  'wiki/_index.md',
  'wiki/concepts/alpha.md',
  '.learnings/LEARNINGS.md',
  '.env',
]
const APPLY = ['--apply', '--yes']
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex')
const sums = (dir: string) => Object.fromEntries(OWNER.map((f) => [f, sha(join(dir, f))]))
const json = (p: string) => JSON.parse(readFileSync(p, 'utf8'))
const settings = (dir: string) => join(dir, '.claude', 'settings.json')
const backups = (sb: Sandbox) => readdirSync(sb.home).filter((n) => n.includes('backup'))
const lines = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean) : [])
type Hooks = { hooks?: Record<string, { hooks: { command: string }[] }[]> }
const hookCommands = (s: Hooks) =>
  Object.entries(s.hooks ?? {}).flatMap(([ev, groups]) =>
    groups.flatMap((g) => g.hooks.map((h) => `${ev} ${h.command}`)),
  )

function v1Agent(sb: Sandbox): string {
  const dir = join(sb.home, 'my-agent')
  const r = spawnSync('bash', [join(REPO, 'scripts', 'v1-agent-fixture.sh'), KIT, dir], {
    encoding: 'utf8',
    env: { PATH: sb.bin, HOME: sb.home, GIT_CONFIG_GLOBAL: '/dev/null', PYTHONDONTWRITEBYTECODE: '1' },
  })
  expect(r.status, r.stderr).toBe(0)
  return dir
}
const fresh = () => {
  const { sb, value: dir } = cachedSandbox('v1', v1Agent)
  return { sb, dir }
}
/** The gate (the kit's self-test, minutes: root-install-v1-gate.test.ts) replaced by the installer's test hook, which logs each run. */
const gate = (sb: Sandbox, code = 0, says = '') => ({
  TALOS_INSTALL_GATE_CMD: `echo ran >> "${join(sb.root, 'gate.log')}"; echo "${says}"; exit ${code}`,
})
const gateRuns = (sb: Sandbox) => lines(join(sb.root, 'gate.log')).length
/** Memory search as a new agent gets it, setup.sh replaced by a stand-in that logs its arguments and fails if the carry is still marked under way. */
const search = (sb: Sandbox) => ({
  TALOS_INSTALL_MEMSEARCH_DEFAULT: 'on',
  TALOS_INSTALL_MEMSEARCH_CMD: `[ ! -e "$2/${CARRY}" ] || exit 9; echo "$@" >> "${join(sb.root, 'search.log')}"`,
  TALOS_MEM_BYTES: '1073741824', // under 3 GiB: the reranker step skips itself, so it downloads nothing either
})
const searches = (sb: Sandbox) => lines(join(sb.root, 'search.log'))
const carry = (sb: Sandbox, dir: string, args: string[], env: Record<string, string> = gate(sb)) =>
  run(sb, ['--agent-dir', dir, '--no-app', ...args], env)
const rollback = (sb: Sandbox, dir: string, backup: string) =>
  spawnSync('bash', [join(KIT, 'scripts', 'upgrade.sh'), '--rollback', backup, '--into', dir], {
    encoding: 'utf8',
    env: { PATH: sb.bin, HOME: sb.home, GIT_CONFIG_GLOBAL: '/dev/null' },
  })

// another clone, in the sandbox (a path under /home can stall on macOS, where /home is an automount)
const elsewhere = (sb: Sandbox) => join(sb.root, 'other-clone', 'apps', 'bridge')
const OWN_SERVER = { command: 'my-server', args: [] }
const serverOfAnotherClone = (sb: Sandbox, dir: string) =>
  writeFileSync(
    join(dir, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        'my-own-server': OWN_SERVER,
        'talos-app': { command: 'bun', args: ['run', '--cwd', elsewhere(sb), '--silent', 'start'] },
      },
    }),
  )

/** install.sh in a pseudo-terminal, as a person typing in Terminal has it. script(1) needs a stdin it can ask about. */
function inTerminal(sb: Sandbox, args: string[]) {
  const devnull = openSync('/dev/null', 'r')
  try {
    // macOS: `script -q /dev/null cmd args`; util-linux (Linux): `script -q -e -c 'cmd args' /dev/null` (-e passes the command's exit code on)
    const argv = ['bash', join(REPO, 'install.sh'), ...args]
    const quoted = argv.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(' ')
    const scriptArgs =
      process.platform === 'darwin' ? ['-q', '/dev/null', ...argv] : ['-q', '-e', '-c', quoted, '/dev/null']
    const r = spawnSync('/usr/bin/script', scriptArgs, {
      encoding: 'utf8',
      cwd: REPO,
      stdio: [devnull, 'pipe', 'pipe'],
      env: {
        PATH: sb.bin,
        HOME: sb.home,
        GIT_CONFIG_GLOBAL: '/dev/null',
        PYTHONDONTWRITEBYTECODE: '1',
        TALOS_INSTALL_OS: 'Darwin',
        TALOS_INSTALL_MEMSEARCH_DEFAULT: 'off', // a new agent's search downloads a venv and a model: not in tests
        TALOS_FORCE_ARCH: 'arm64',
        TERM: 'dumb',
      },
    })
    return { code: r.status, out: `${r.stdout}${r.stderr}` }
  } finally {
    closeSync(devnull)
  }
}

describe('root install.sh on an unstamped kit 1.x agent folder: without a yes', () => {
  it("prints each tool's plan and changes nothing (byte-for-byte, .git included), in Terminal too", () => {
    const { sb, dir } = fresh()
    if (existsSync('/usr/bin/script')) {
      const plain = treeHash(dir)
      const typed = inTerminal(sb, ['--agent-dir', dir, '--no-app'])
      expect(typed.code, typed.out).toBe(10) // "needs your OK"
      expect(typed.out).toContain('would write the talos-app server into')
      expect(typed.out).toContain('Plan only')
      expect(treeHash(dir)).toBe(plain)
    }
    // a server that points at another clone, and a registered hook whose script is gone
    serverOfAnotherClone(sb, dir)
    const s = json(settings(dir))
    s.hooks.Stop = [{ hooks: [{ type: 'command', command: 'python3 "$CLAUDE_PROJECT_DIR/hooks/gone.py"' }] }]
    writeFileSync(settings(dir), JSON.stringify(s, null, 2))
    const before = treeHash(dir)
    // Library: a newer Bun keeps its transpiler cache in ~/Library/Caches/bun when it runs adopt's dry run
    const siblings = () => readdirSync(sb.home).filter((n) => n !== 'Library')
    const beside = siblings()
    const r = carry(sb, dir, [], { ...gate(sb), ...search(sb) })
    expect(r.code, r.out).toBe(10)
    for (const line of [
      'an agent from kit 1.x with no .talos-version',
      '+ hooks/pre-tool-guard.py', // upgrade.sh's own dry run: the guard is new, the stale hook is updated
      '~ hooks/session-start.py',
      'would add pre-tool-guard.py on PreToolUse', // settings-merge.py's
      'STALE: gone.py on Stop',
      'next step (settings-merge.py, with a backup first) adds these entries and keeps your permissions',
      `adopt --agent-dir ${printedPath(dir)}`,
      elsewhere(sb),
      `would: semantic memory search for this agent: bash ${dir}/scripts/memory/setup.sh`,
      'reranker: would be skipped (1 GiB of memory here',
      'Nothing was changed.',
      `--agent-dir ${printedPath(dir)} --apply`,
    ])
      expect(r.out).toContain(line)
    expect(r.out).toMatch(
      /covers, in your folder: CLAUDE\.md, memory\/ \(\d+ files\), wiki\/ \(your notes\), \.learnings\/ \(\d+ files\), \.env, \.claude\/ \(your settings\)/,
    )
    expect(r.out).not.toContain('STALE: pre-tool-guard.py') // the upgrade is about to add it
    const both = carry(sb, dir, ['--dry-run', '--apply'])
    expect(both.code).toBe(2)
    expect(both.stderr).toContain('contradict')
    const noYes = carry(sb, dir, ['--apply'])
    expect(noYes.code).toBe(10)
    expect(noYes.stderr).toContain('--apply --yes')
    expect(treeHash(dir)).toBe(before)
    expect(siblings()).toEqual(beside) // no backup folder, nothing beside it
    expect([gateRuns(sb), searches(sb)]).toEqual([0, []])
  })
})

describe('root install.sh --apply: refused before anything is written', () => {
  type Case = [string, (sb: Sandbox, dir: string) => string | undefined, string[]]
  const move = (to: string) => (sb: Sandbox, dir: string) => {
    mkdirSync(join(sb.home, dirname(to)), { recursive: true })
    renameSync(dir, join(sb.home, to))
    return join(sb.home, to)
  }
  const file = (name: string, text: string) => (_sb: Sandbox, dir: string) => {
    writeFileSync(join(dir, name), text)
    return undefined
  }
  const linkOut = (name: string) => (sb: Sandbox, dir: string) => {
    const out = join(sb.root, 'outside', name)
    mkdirSync(dirname(out), { recursive: true })
    if (existsSync(join(dir, name))) renameSync(join(dir, name), out)
    symlinkSync(out, join(dir, name))
    return undefined
  }
  const PROTECTED = ['inside Desktop, Documents or Downloads', '--allow-protected-folder']
  const CASES: Case[] = [
    ['a folder under ~/Documents', move('Documents/my-agent'), PROTECTED],
    ['a folder under ~/documents (a Mac ignores letter case)', move('documents/my-agent'), PROTECTED],
    ['a folder in Dropbox', move('Dropbox/my-agent'), ['cloud-synced', '--allow-synced-folder']],
    ['a kit file that is a link out of the folder', linkOut('hooks/session-start.py'), ['hooks/session-start.py -> ']],
    [
      'hooks/ and .mcp.json as links, both named',
      (sb, dir) => linkOut('hooks')(sb, dir) ?? linkOut('.mcp.json')(sb, dir),
      ['hooks -> ', '.mcp.json -> ', 'Replace each link'],
    ],
    ['a .talos-version link that leads nowhere', linkOut('.talos-version'), ['.talos-version -> ']],
    ['a settings.json that does not parse', file('.claude/settings.json', '{ "a": ,,, }\n'), ['is not valid JSON']],
    ['an .mcp.json that does not parse', file('.mcp.json', '{ not json\n'), ['.mcp.json is not valid JSON']],
    [
      'an mcpServers that is not an object',
      file('.mcp.json', '{"mcpServers": []}\n'),
      ['mcpServers that is not an object'],
    ],
    [
      'an MCP-apps catalog that does not parse',
      (sb) => {
        const apps = join(sb.home, '.config', 'talos', 'app', 'apps')
        mkdirSync(apps, { recursive: true })
        writeFileSync(join(apps, 'catalog.json'), '{ not json')
        return undefined
      },
      ['catalog'],
    ],
    [
      'a folder that is not a kit agent',
      (sb) => {
        mkdirSync(join(sb.home, 'notes', 'memory'), { recursive: true })
        writeFileSync(join(sb.home, 'notes', 'CLAUDE.md'), '# mine\n')
        return join(sb.home, 'notes')
      },
      ['is not a Talos agent', 'talos-app adopt --agent-dir '],
    ],
  ]
  it.each(CASES)('%s', (_name, change, says) => {
    const { sb, dir: made } = fresh()
    const dir = change(sb, made) ?? made
    const outside = () => (existsSync(join(sb.root, 'outside')) ? treeHash(join(sb.root, 'outside')) : '')
    const before = [treeHash(dir), outside()]
    const r = carry(sb, dir, APPLY)
    expect(r.code, r.out).toBe(1)
    for (const s of says) expect(r.stderr).toContain(s)
    expect([treeHash(dir), outside()]).toEqual(before)
    expect(backups(sb)).toEqual([])
    expect(gateRuns(sb)).toBe(0)
  })

  it('the two folder refusals each have a flag that lets the folder through', () => {
    const { sb, dir: made } = fresh()
    const dir = move('Documents/Dropbox/my-agent')(sb, made)
    const r = carry(sb, dir, ['--allow-protected-folder', '--allow-synced-folder'])
    expect(r.code, r.out).toBe(10)
    expect(r.out).toContain('Plan only')
  })
})

describe('root install.sh --apply --yes', () => {
  /** A finished carry, made once; every test below starts from it. */
  const carried = () => {
    const { sb, value } = cachedSandbox('carried', (box) => {
      const dir = v1Agent(box)
      serverOfAnotherClone(box, dir)
      const was = {
        owner: sums(dir),
        settings: readFileSync(settings(dir), 'utf8'),
        mcp: readFileSync(join(dir, '.mcp.json'), 'utf8'),
      }
      return { dir, was, r: carry(box, dir, APPLY, { ...gate(box), ...search(box) }) }
    })
    expect(value.r.code, value.r.out).toBe(0)
    return { sb, ...value }
  }

  it('upgrades and stamps the code, merges the hook after a backup, and leaves every owner file byte-for-byte as it was', () => {
    const { sb, dir, was, r } = carried()
    expect(sums(dir)).toEqual(was.owner)
    expect(sha(join(dir, 'hooks', 'session-start.py'))).toBe(sha(join(KIT, 'hooks', 'session-start.py')))
    expect(existsSync(join(dir, 'hooks', 'pre-tool-guard.py'))).toBe(true)
    expect(readFileSync(join(dir, '.talos-version'), 'utf8')).toContain('upgraded_from=unstamped')
    // upgrade.sh's full backup, beside the folder, with .mcp.json and settings.json in its receipt
    expect(backups(sb)).toHaveLength(1)
    const backup = join(sb.home, backups(sb)[0] as string)
    expect(readFileSync(join(backup, 'tree', '.claude', 'settings.json'), 'utf8')).toBe(was.settings)
    expect(lines(join(backup, '_upgrade-receipt.txt'))).toEqual(
      expect.arrayContaining(['UPDATED\t.mcp.json', 'UPDATED\t.claude/settings.json']),
    )
    // settings.json: its own backup first, then only the hook added
    const now = json(settings(dir))
    expect(now.permissions).toEqual(JSON.parse(was.settings).permissions)
    expect(now.permissions.allow).toContain('Bash(my-own-tool:*)')
    expect(hookCommands(now)).toEqual(expect.arrayContaining(hookCommands(JSON.parse(was.settings))))
    expect(hookCommands(now).some((h) => h.startsWith('PreToolUse') && h.includes('pre-tool-guard.py'))).toBe(true)
    const own = readdirSync(join(dir, '.claude')).find((n) => n.startsWith('settings.json.bak-')) as string
    expect(readFileSync(join(dir, '.claude', own), 'utf8')).toBe(was.settings)
    // the talos-app server points at this clone (bun with both folder-loading flags off), the owner's own server stays
    const bridge = join(REPO, 'apps', 'bridge')
    const servers = json(join(dir, '.mcp.json')).mcpServers
    expect(Object.keys(servers).sort()).toEqual(['my-own-server', 'talos-app'])
    expect(servers['my-own-server']).toEqual(OWN_SERVER)
    expect(servers['talos-app'].args).toEqual([
      '--no-env-file',
      `--config=${join(bridge, 'bunfig.toml')}`,
      join(bridge, 'src', 'server.ts'),
    ])
    // the order: the code, the merge, the connection, the summary with its undo, and only then memory search, once
    const steps = [
      'TALOS UPGRADE',
      'TALOS_INSTALL_GATE_CMD runs instead of scripts/self-test.sh',
      'adding pre-tool-guard.py',
      'connected:',
      '== Carried onto this kit',
      `--rollback ${backup}`,
      '== Semantic memory search',
      '   set up semantic memory search',
      'reranker: skipped (1 GiB of memory here',
      'Next: ./install.sh',
    ].map((s) => r.out.lastIndexOf(s))
    expect(steps).not.toContain(-1)
    expect(steps).toEqual([...steps].sort((a, b) => a - b))
    expect(gateRuns(sb)).toBe(1)
    expect(searches(sb)).toEqual([`--agent-dir ${dir} --embed-model auto --no-job`])
    expect(existsSync(join(dir, CARRY))).toBe(false)
  })

  it("the next run finds a Talos agent, not an unfinished carry (a hook the owner took out stays out), and its own notes' findings read as notes", () => {
    const { sb, dir, was } = carried()
    const s = json(settings(dir))
    for (const g of s.hooks.PreToolUse)
      g.hooks = g.hooks.filter((h: { command: string }) => !h.command.includes('pre-tool-guard'))
    writeFileSync(settings(dir), JSON.stringify(s, null, 2))
    const r = carry(sb, dir, ['--yes'])
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('already a Talos agent')
    expect(r.out).not.toContain('2b/7')
    expect(readFileSync(settings(dir), 'utf8')).not.toContain('pre-tool-guard')
    expect(sums(dir)).toEqual(was.owner)
    expect(r.out).toContain('note: wiki/_onboarding-progress.md missing')
    expect(r.out).not.toMatch(/^ +FAIL /m)
    expect(r.out).toContain('notes about your own files (above); the install itself is done.')
  })

  it('the rollback it prints puts .mcp.json, settings.json and the code back', () => {
    const { sb, dir, was } = carried()
    const back = rollback(sb, dir, join(sb.home, backups(sb)[0] as string))
    expect(back.status, back.stdout + back.stderr).toBe(0)
    expect(readFileSync(join(dir, '.mcp.json'), 'utf8')).toBe(was.mcp)
    expect(readFileSync(settings(dir), 'utf8')).toBe(was.settings)
    expect(readFileSync(join(dir, 'hooks', 'session-start.py'), 'utf8')).toContain('stale hook from kit 1.x')
    expect(existsSync(join(dir, '.talos-version'))).toBe(false)
    expect(sums(dir)).toEqual(was.owner)
  })
})

describe('root install.sh --apply: a carry that stopped halfway', () => {
  it('a gate that fails stops it before the merge and says whose problem it is; it runs again until it passes, and a rollback takes out the .mcp.json the carry made', () => {
    const { sb, dir } = fresh()
    rmSync(join(dir, '.mcp.json'))
    const stopped = (says: string) => {
      const r = carry(sb, dir, APPLY, gate(sb, 1, says))
      expect(r.code, r.out).toBe(1)
      expect(r.stderr).toContain('THE GATE FAILED')
      expect(existsSync(join(dir, '.talos-version'))).toBe(true) // stamped by upgrade.sh, but not carried
      expect(readFileSync(join(dir, CARRY), 'utf8')).not.toContain('gate=passed')
      expect(readFileSync(settings(dir), 'utf8')).not.toContain('pre-tool-guard')
      return r.stderr
    }
    // a kit test that fails while its copy in the folder is the kit's own, byte for byte: the kit's problem
    const kitTest = '  FAIL  scripts/test-permission-relay.sh fails'
    const theirs = stopped(kitTest)
    expect(theirs).toContain("the failing tests are the kit's own (scripts/test-permission-relay.sh), unchanged")
    expect(theirs).toMatch(/1\) roll back: bash .*upgrade\.sh --rollback .* --into /)
    expect(theirs).toContain(`2) update the kit: git -C ${REPO} pull`)
    expect(theirs).toContain('3) run ./install.sh --agent-dir')
    // the same test, edited in the folder: no longer said to be the kit's
    writeFileSync(join(dir, 'scripts', 'test-permission-relay.sh'), '# edited by the owner\n')
    expect(stopped(kitTest)).toContain("it may be this Mac's tools or something in your folder")
    const plan = carry(sb, dir, [])
    expect(plan.code, plan.out).toBe(10)
    expect(plan.out).toContain('a carry onto this kit that did not finish')
    expect(plan.out).toContain('the gate runs again first')
    const ok = carry(sb, dir, APPLY)
    expect(ok.code, ok.out).toBe(0)
    expect(gateRuns(sb)).toBe(3)
    expect(readFileSync(settings(dir), 'utf8')).toContain('pre-tool-guard')
    expect(existsSync(join(dir, CARRY))).toBe(false)
    expect(backups(sb)).toHaveLength(1) // no second upgrade
    expect(existsSync(join(dir, '.mcp.json'))).toBe(true)
    expect(rollback(sb, dir, join(sb.home, backups(sb)[0] as string)).status).toBe(0)
    expect(existsSync(join(dir, '.mcp.json'))).toBe(false)
  })

  it('the rollback a failed gate prints ends the carry; one from another backup leaves its note alone', () => {
    const { sb, dir } = fresh()
    const before = sums(dir)
    expect(carry(sb, dir, APPLY, gate(sb, 1)).code).toBe(1)
    const backup = /^backup=(.*)$/m.exec(readFileSync(join(dir, CARRY), 'utf8'))?.[1] ?? ''
    const rb = rollback(sb, dir, backup)
    expect(rb.status, rb.stdout + rb.stderr).toBe(0)
    expect(existsSync(join(dir, CARRY))).toBe(false)
    expect(existsSync(join(dir, '.talos-version'))).toBe(false)
    expect(sums(dir)).toEqual(before)
    writeFileSync(join(dir, CARRY), 'backup=/nowhere/else\n')
    expect(rollback(sb, dir, backup).stdout).toContain('kept .talos-carry: it names another backup (/nowhere/else)')
    expect(existsSync(join(dir, CARRY))).toBe(true)
  })

  it('a step after the gate that fails (the merge) is finished by the next run, without a second gate, upgrade or memory search', () => {
    const { sb, dir } = fresh()
    const env = { ...gate(sb), ...search(sb) }
    // the merge's dry run only reads .claude/; its write needs the folder writable: shut, the merge fails after upgrade.sh
    chmodSync(join(dir, '.claude'), 0o555)
    const first = carry(sb, dir, APPLY, env)
    chmodSync(join(dir, '.claude'), 0o755)
    expect(first.code, first.out).toBe(1)
    expect(first.stderr).toContain('settings-merge.py --apply failed')
    expect(readFileSync(join(dir, CARRY), 'utf8')).toContain('gate=passed')
    expect(searches(sb)).toEqual([])
    const again = carry(sb, dir, APPLY, env)
    expect(again.code, again.out).toBe(0)
    expect(readFileSync(settings(dir), 'utf8')).toContain('pre-tool-guard')
    expect(existsSync(join(dir, CARRY))).toBe(false)
    expect([gateRuns(sb), backups(sb).length, searches(sb).length]).toEqual([1, 1, 1])
  })
})
