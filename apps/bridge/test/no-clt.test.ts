// G2: a Mac with no Apple command line tools. /usr/bin/git and /usr/bin/python3 there are stubs that open an install dialog when
// RUN. The fake machine: a stub (named by TALOS_TEST_SHIM_*, a test seam that stands for a Mac) that leaves a mark when it runs,
// and an `xcode-select` that fails. An undo snapshot, the facts and the sandbox's excludes must never run the stub.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadEnv } from '../src/config.ts'
import { liveRuleProblems } from '../src/doctor-guards.ts'
import { excludesFileFromGitConfigs } from '../src/guards/os-sandbox.ts'
import { repairAgentFolder } from '../src/repair-agent-folder.ts'
import { type RunAsync, runCommandAsync } from '../src/run-command.ts'
import { findPython3 as find, PYTHON_RULES } from '../src/supervisor/worker-hook.ts'
import { snapshotFolder } from '../src/undo/snapshot.ts'
import { tempHome } from './helpers.ts'

function exe(path: string, body: string) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, body)
  chmodSync(path, 0o755)
}

function fakeMac() {
  const root = realpathSync(tempHome('talos-noclt-')) // resolved: /var is a link to /private/var on a Mac
  const ran = join(root, 'stub-ran')
  const stubs = join(root, 'usr-bin')
  const bin = join(root, 'bin')
  for (const n of ['git', 'python3']) exe(join(stubs, n), `#!/bin/sh\ntouch ${ran}\n`)
  exe(join(bin, 'xcode-select'), '#!/bin/sh\nexit 2\n')
  const env = {
    PATH: `${stubs}:${bin}`,
    TALOS_TEST_SHIM_PYTHON: join(stubs, 'python3'),
    TALOS_TEST_SHIM_GIT: join(stubs, 'git'),
  }
  return { root, ran, env }
}

describe('undo snapshot on a Mac with no command line tools', () => {
  test('a folder with a .git is copied, and git is never run', async () => {
    const m = fakeMac()
    const folder = join(m.root, 'proj')
    mkdirSync(join(folder, '.git'), { recursive: true })
    writeFileSync(join(folder, 'a.txt'), 'hello')
    const calls: string[][] = []
    const run: RunAsync = (cmd, cwd, o) => {
      calls.push(cmd)
      return runCommandAsync(cmd, cwd, o)
    }
    const s = await snapshotFolder({
      folder,
      thread: 't1',
      turn: 'u1',
      undoDir: join(m.root, 'undo'),
      env: m.env,
      run,
    })
    expect(s).toMatchObject({ state: 'ready' })
    expect(s.kind).toBe('copy')
    expect(calls.filter((c) => c[0] === 'git')).toEqual([])
    expect(existsSync(m.ran)).toBe(false)
  })

  test('a folder with no .git above it is copied without asking git', async () => {
    const m = fakeMac()
    const folder = join(m.root, 'tarball')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'a.txt'), 'hello')
    const calls: string[][] = []
    const run: RunAsync = (cmd, cwd, o) => {
      calls.push(cmd)
      return runCommandAsync(cmd, cwd, o)
    }
    const s = await snapshotFolder({ folder, thread: 't1', turn: 'u1', undoDir: join(m.root, 'undo'), env: m.env, run })
    expect(s.kind).toBe('copy')
    expect(calls.filter((c) => c[0] === 'git')).toEqual([])
  })
})

describe('the sandbox excludes are read without running git', () => {
  const read = (files: Record<string, string>) => (p: string) =>
    files[p.replace(/^.*?(\.config\/git\/config|\.gitconfig)$/, '$1')] ?? null
  test('core.excludesFile from ~/.gitconfig, which wins over the XDG file', () => {
    expect(
      excludesFileFromGitConfigs(
        '/home/alex',
        read({
          '.config/git/config': '[core]\n\texcludesfile = ~/xdg-ignore\n',
          '.gitconfig': '[user]\n name = A\n[core]\n  excludesFile = "~/my-ignore" # mine\n',
        }),
      ),
    ).toBe('~/my-ignore')
  })
  test('another section, or none, is null', () => {
    expect(excludesFileFromGitConfigs('/home/alex', read({ '.gitconfig': '[user]\n excludesFile = x\n' }))).toBeNull()
    expect(excludesFileFromGitConfigs('/home/alex', read({}))).toBeNull()
  })
})

describe('the permission hook python3', () => {
  // no system folder tried first: the fake machine's PATH is all there is (put back after each test)
  const was = PYTHON_RULES.preferredDir
  beforeEach(() => {
    PYTHON_RULES.preferredDir = null
  })
  afterEach(() => {
    PYTHON_RULES.preferredDir = was
  })
  const findPython3 = find
  test("TALOS_PYTHON is used when it is the user's own file, even under the home; a stub on PATH is not", () => {
    const m = fakeMac()
    const py = join(m.root, 'app', 'python', 'bin', 'python3')
    mkdirSync(join(py, '..'), { recursive: true })
    writeFileSync(py, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]))
    chmodSync(py, 0o755)
    const got = findPython3({
      ...m.env,
      HOME: m.root,
      TALOS_APP_HOME: join(m.root, 'app'),
      TALOS_PYTHON: py,
      PATH: m.env.PATH,
    })
    expect(got).toBe(py)
    expect(existsSync(m.ran)).toBe(false)
  })

  // R1-6: a user-owned file is not enough: it must lie inside <talosHome>/python (real paths), or be root's own
  test('a user-owned TALOS_PYTHON outside <talosHome>/python is refused, and so is a link that leads out of it', () => {
    const m = fakeMac()
    const elsewhere = join(m.root, 'elsewhere', 'python3')
    mkdirSync(join(elsewhere, '..'), { recursive: true })
    writeFileSync(elsewhere, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]))
    chmodSync(elsewhere, 0o755)
    const env = { ...m.env, HOME: m.root, TALOS_APP_HOME: join(m.root, 'app'), PATH: '' }
    expect(findPython3({ ...env, TALOS_PYTHON: elsewhere })).toBeNull()
    mkdirSync(join(m.root, 'app', 'python', 'bin'), { recursive: true })
    const link = join(m.root, 'app', 'python', 'bin', 'python3')
    symlinkSync(elsewhere, link)
    expect(findPython3({ ...env, TALOS_PYTHON: link })).toBeNull()
    // and with no Talos home named at all, nothing user-owned is the app's python
    expect(findPython3({ HOME: m.root, TALOS_PYTHON: elsewhere, PATH: '' })).toBeNull()
  })

  test('TALOS_PYTHON inside a thread folder is refused', () => {
    const m = fakeMac()
    const py = join(m.root, 'thread', 'python3')
    mkdirSync(join(py, '..'), { recursive: true })
    writeFileSync(py, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]))
    chmodSync(py, 0o755)
    expect(findPython3({ HOME: m.root, TALOS_PYTHON: py, PATH: '' }, [join(m.root, 'thread')])).toBeNull()
  })

  test('a group-writable TALOS_PYTHON is refused', () => {
    const m = fakeMac()
    const py = join(m.root, 'app', 'python3')
    mkdirSync(join(py, '..'), { recursive: true })
    writeFileSync(py, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]))
    chmodSync(py, 0o775)
    expect(findPython3({ HOME: m.root, TALOS_PYTHON: py, PATH: '' })).toBeNull()
  })
})

describe('doctor on a Mac with no command line tools', () => {
  test('the rule check runs no python3 when there is none', () => {
    const m = fakeMac()
    const agent = join(m.root, 'agent')
    mkdirSync(join(agent, 'hooks'), { recursive: true })
    writeFileSync(join(agent, 'hooks', 'action-rules.py'), '')
    expect(liveRuleProblems(agent, { ...m.env })).toEqual([])
    expect(existsSync(m.ran)).toBe(false)
  })
})

// The repair runs the kit's hook merge on a scratch copy and writes the result back through the descriptor it checked (safe-settings.ts).
// The migration of old shipped commands (settings-merge.py, exact strings only) must work through that path, and an owner's edit survive it.
describe('the repair migrates old kit hook commands through the checked write-back', () => {
  const REPO = join(import.meta.dir, '..', '..', '..')
  type Settings = { hooks: Record<string, { hooks: { command: string }[] }[]>; statusLine: { command: string } }
  const template = JSON.parse(
    readFileSync(join(REPO, 'kit', 'templates', 'dot-claude', 'settings.json'), 'utf8'),
  ) as Settings
  const olds = JSON.parse(readFileSync(join(REPO, 'kit', 'scripts', '_settings_old_commands.json'), 'utf8')) as {
    hooks: string[]
    statusLine: string[]
  }
  const role = (c: string) => /(?:python3|"\$py") "\$f"([^;]*)/.exec(c)?.[1]?.trim()
  const script = (c: string) => /hooks\/([A-Za-z0-9_.-]+\.(?:py|sh))/.exec(c)?.[1] as string

  test("old strings become the template's; the owner's edit stays; the file is written once, through the checked descriptor", () => {
    const dir = tempHome('talos-merge-')
    const home = tempHome('talos-merge-home-')
    mkdirSync(join(dir, '.claude'), { recursive: true })
    mkdirSync(join(dir, 'hooks'))
    const live = JSON.parse(JSON.stringify(template)) as Settings
    const mine =
      'f="$CLAUDE_PROJECT_DIR/hooks/claim-gate.py"; [ -f "$f" ] || exit 0; timeout 5 /opt/homebrew/bin/python3 -X dev "$f"'
    for (const gs of Object.values(live.hooks))
      for (const g of gs)
        for (const h of g.hooks) {
          writeFileSync(join(dir, 'hooks', script(h.command)), '')
          if (!h.command.includes('TALOS_PYTHON')) continue
          const old = olds.hooks.filter((o) => o.includes(`hooks/${script(h.command)}"`) && role(o) === role(h.command))
          expect(old.length, h.command).toBe(1)
          h.command = old[0] as string
        }
    live.statusLine.command = olds.statusLine[0] as string
    const stop = live.hooks.Stop?.[0]?.hooks[0]
    if (stop) stop.command = mine
    writeFileSync(join(dir, '.claude', 'settings.json'), JSON.stringify(live, null, 2))
    const r = repairAgentFolder(loadEnv({ TALOS_APP_HOME: home, PATH: process.env.PATH, HOME: home }), dir, true, {
      userHome: home,
      kitHome: join(home, 'none'),
    })
    const got = JSON.parse(readFileSync(join(dir, '.claude', 'settings.json'), 'utf8')) as Settings
    expect(r.result.notes.join(' ')).not.toContain('could not be started')
    expect(got.statusLine.command).toBe(template.statusLine.command)
    let kept = 0
    for (const [ev, gs] of Object.entries(template.hooks))
      for (const [i, g] of gs.entries())
        for (const [j, h] of g.hooks.entries()) {
          const have = got.hooks[ev]?.[i]?.hooks[j]?.command
          if (ev === 'Stop' && i === 0 && j === 0) {
            expect(have).toBe(mine)
            kept++
          } else expect(have, `${ev} ${script(h.command)}`).toBe(h.command)
        }
    expect(kept).toBe(1)
  })
})
