// The root ./install.sh pre-flight (step 1): every tool it needs, at the version it needs, checked before anything changes.
// Each tool is hidden from PATH one at a time, and old versions are faked with stub binaries that print what the real ones
// print. A failure must name the tool, the version found against the version needed, and the way to get it with no admin
// password, then exit 3 with nothing changed. The harness (private PATH, sandbox HOME) is root-install-harness.ts.
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { calls, REPO, runAside as run, type Sandbox, sandbox, snapshot, which } from './root-install-harness.ts'

vi.setConfig({ testTimeout: scaled(120_000) }) // two whole dry runs in some tests: 20 s on a loaded machine

/** Replace a tool in the sandbox PATH with a script (a real tool there is a link: removed first, never written through). */
function put(sb: Sandbox, name: string, body: string) {
  rmSync(join(sb.bin, name), { force: true })
  writeFileSync(join(sb.bin, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(sb.bin, name), 0o755)
}
const hide = (sb: Sandbox, ...names: string[]) => {
  for (const n of names) rmSync(join(sb.bin, n), { force: true })
}
/** The "Cannot continue" list: one entry per problem. */
const problems = (out: string) =>
  out
    .split('\n')
    .filter((l) => l.startsWith('  - '))
    .map((l) => l.slice(4))

/** Runs the installer and asserts the refusal shape every pre-flight failure shares: exit 3, nothing written, nothing built. */
async function refused(sb: Sandbox, args: string[] = ['--yes']) {
  const before = snapshot(sb.home)
  const r = await run(sb, args)
  expect(r.code, r.out).toBe(3)
  expect(r.stderr).toContain('Nothing was changed')
  expect(r.out).not.toContain('2/7 Agent folder')
  expect(existsSync(sb.agent)).toBe(false)
  expect(snapshot(sb.home)).toEqual(before)
  expect(calls(sb).filter((c) => !c.startsWith('osascript'))).toEqual([])
  return { ...r, list: problems(r.stderr) }
}

const NEED = {
  node: (/"node": *">= *(\d+)/.exec(readFileSync(join(REPO, 'package.json'), 'utf8')) ?? [])[1] as string,
  pnpm: (/"packageManager": *"pnpm@([\d.]+)/.exec(readFileSync(join(REPO, 'package.json'), 'utf8')) ?? [])[1] as string,
  swift: (/swift-tools-version: *([\d.]+)/.exec(readFileSync(join(REPO, 'apps/desktop/Package.swift'), 'utf8')) ??
    [])[1] as string,
}

describe.concurrent('the Bun floor', () => {
  it('is one number: install.sh asks for the same Bun that the gate and the doctor check', () => {
    const read = (file: string, re: RegExp) => (re.exec(readFileSync(join(REPO, file), 'utf8')) ?? [])[1]
    const doctor = read('apps/bridge/src/bun-floor.ts', /export const BUN_FLOOR = '([\d.]+)'/)
    expect(doctor).toBe('1.4.4')
    expect(read('install.sh', /^BUN_NEED=([\d.]+)/m)).toBe(doctor)
    expect(read('scripts/gate.sh', /^BUN_FLOOR=([\d.]+)/m)).toBe(doctor)
  })
})

/** Every problem as [how its line starts, words it must carry (letter case aside)], all listed by one run, in this order. */
function lists(r: { list: string[]; stderr: string }, want: [string, string[]][]) {
  for (const [i, [starts, words]] of want.entries()) {
    expect(r.list[i]?.startsWith(starts), `${starts}\n${r.stderr}`).toBe(true)
    for (const w of words) expect(r.list[i]?.toLowerCase(), starts).toContain(w.toLowerCase())
  }
  expect(r.list).toHaveLength(want.length)
}
const PATH_LINE = `echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zprofile`
const IT = `ask IT for the Xcode Command Line Tools with Swift ${NEED.swift}+`

describe.concurrent('root install.sh pre-flight: what is missing or too old is named, all of it in one run, with the way to get it', () => {
  it('missing tools', async () => {
    const sb = sandbox()
    hide(sb, 'node', 'pnpm', 'bun', 'claude', 'swift', 'xcode-select', 'tmux') // tmux is a note, never a problem
    lists(await refused(sb), [
      [
        `Node ${NEED.node} or newer: not found`,
        ['No admin needed', 'fnm.vercel.app/install', `fnm install ${NEED.node}`],
      ],
      [`pnpm ${NEED.pnpm} or newer: not found`, ['No admin needed', 'corepack enable pnpm']],
      ['Bun 1.4.4 or newer: not found', ['No admin needed', 'https://bun.sh/install', '~/.bun']],
      ['Claude Code 2.1.304 or newer: not found', ['claude.ai/install.sh', 'does not change your PATH', PATH_LINE]],
      [`Xcode Command Line Tools with Swift ${NEED.swift} or newer: not installed`, [IT]],
    ])
    const bare = sandbox()
    hide(bare, 'git', 'python3')
    lists(await refused(bare), [
      ['git: not found', ['Command Line Tools', 'ask IT']],
      ['python3 3.9 or newer: not found', ['Command Line Tools', 'ask IT']],
    ])
  })

  it('tools that are too old: found against needed', async () => {
    const sb = sandbox()
    put(sb, 'node', 'echo 22.3.0')
    put(sb, 'pnpm', 'echo 9.15.0')
    put(sb, 'bun', 'echo 1.4.3')
    put(sb, 'claude', 'echo "2.1.303 (Claude Code)"')
    put(sb, 'python3', 'echo "Python 3.8.10"')
    put(sb, 'swift', 'echo "swift-driver version: 1.90.11.1 Apple Swift version 5.10 (swiftlang-5.10.0.13)"')
    put(sb, 'tmux', 'echo "tmux 3.1c"')
    const r = await refused(sb)
    lists(r, [
      ['python3 3.9 or newer: found 3.8.10', ['ask IT']],
      [`Node ${NEED.node} or newer: found 22.3.0`, ['fnm']],
      [`pnpm ${NEED.pnpm} or newer: found 9.15.0`, ['corepack']],
      ['Bun 1.4.4 or newer: found 1.4.3', ['bun upgrade']],
      ['Claude Code 2.1.304 or newer: found 2.1.303', ['claude update']],
      [`Swift ${NEED.swift} or newer: found 5.10`, [IT]],
    ])
    expect(r.out).toContain('note: tmux 3.2 or newer: found 3.1')
  })

  it('a Claude Code whose installer left ~/.local/bin off the PATH, and a tool that prints no version, are said as that', async () => {
    const sb = sandbox()
    put(sb, 'bun', 'exit 0')
    hide(sb, 'claude')
    const claude = join(sb.home, '.local', 'bin', 'claude')
    mkdirSync(join(sb.home, '.local', 'bin'), { recursive: true })
    writeFileSync(claude, '#!/bin/sh\necho "2.1.325 (Claude Code)"\n', { mode: 0o755 })
    const r = await refused(sb)
    lists(r, [
      ['Bun 1.4.4 or newer: found', ['did not say its version']],
      [`Claude Code is installed (${claude}) but ~/.local/bin is not on your PATH`, [PATH_LINE]],
    ])
    expect(r.list[1]).not.toContain('claude.ai/install.sh') // nothing to install again
  })

  it('exactly the minimum passes, and a version that is newer in a lower part only is not read as older (3.10 > 3.9)', async () => {
    const sb = sandbox()
    put(sb, 'tmux', 'echo "tmux next-3.6"')
    // asked its version it says 1.4.4; asked to run the pre-flight's one-line script (a bun that runs nothing is refused) it runs it
    put(sb, 'bun', 'case "$*" in *talos-bun-ok*) echo talos-bun-ok ;; *) echo 1.4.4 ;; esac')
    put(sb, 'claude', 'case "$1" in --version) echo "2.1.304 (Claude Code)" ;; esac')
    put(sb, 'swift', `echo "Apple Swift version ${NEED.swift} (swiftlang-6.2.0.1)"`)
    const python = which('python3')
    put(sb, 'python3', `case "$1" in --version) echo "Python 3.10.2" ;; *) exec "${python}" "$@" ;; esac`)
    const r = await run(sb, ['--dry-run'])
    expect(r.code, r.out).toBe(0)
    expect(r.out).not.toContain('PROBLEM')
    expect(r.out).toContain('found tmux 3.6')
    expect(r.out).toContain('found python3 3.10.2')
    expect(r.out).not.toMatch(/note: tmux|micromamba/)
  })
})

describe.concurrent('root install.sh pre-flight: tmux, Homebrew and the Command Line Tools', () => {
  /** The commands the pre-flight prints for tmux without admin, one per line, as they would be pasted. */
  const routeLines = (stdout: string) => {
    const at = stdout.split('\n')
    const from = at.findIndex((l) => l.startsWith('tmux with no admin password'))
    const to = at.findIndex((l, i) => i > from && l.startsWith('Then open a new terminal'))
    return at.slice(from + 2, to).map((l) => l.replace(/^ {2}/, ''))
  }

  it('no tmux and no Homebrew: a note that says what it costs, and exact commands into ~/.local, safe to run twice', async () => {
    const sb = sandbox()
    hide(sb, 'tmux')
    const r = await run(sb, ['--dry-run'])
    expect(r.code, r.out).toBe(0)
    for (const w of [
      'note: tmux 3.2 or newer: not found',
      'threads',
      "agent's screen",
      "CLI runtime runs in the app's own window",
      'SDK keeps running',
      'No Homebrew here',
      'ask IT for tmux or Homebrew',
    ])
      expect(r.out).toContain(w)
    const lines = routeLines(r.stdout)
    // micromamba pinned to one release, and its binary checked against that release's published SHA-256 before it is used
    expect(lines).toContain(
      'curl -fsSL -o ~/.local/talos-tmux-tools/micromamba.download https://github.com/mamba-org/micromamba-releases/releases/download/2.10.0-0/micromamba-osx-arm64',
    )
    const check = lines.find((l) => l.includes('shasum -a 256 -c -'))
    expect(check).toContain('c547639f5caf742236641c362746abb4a3505774753ecd08fe341643670c4c01')
    expect(check?.indexOf('shasum')).toBeLessThan(check?.indexOf('chmod +x') ?? 0)
    expect(lines.some((l) => l.endsWith("--override-channels 'tmux=3.8_'"))).toBe(true)
    // the link and ~/.zprofile lines
    const tail = lines.filter((l) => l.startsWith('if [ -e ~/.local/bin/tmux ]') || l.startsWith('grep -qxF'))
    expect(tail).toHaveLength(2)
    const home = join(sb.root, 'route-home')
    mkdirSync(join(home, '.local', 'bin'), { recursive: true })
    writeFileSync(join(home, '.zprofile'), '# mine\n')
    const sh = (h: string) =>
      spawnSync('bash', ['-c', tail.join('\n')], { encoding: 'utf8', env: { HOME: h, PATH: '/usr/bin:/bin' } })
    // twice: one PATH line, the rest of the file kept
    for (const _ of [1, 2]) expect(sh(home).status).toBe(0)
    const prof = readFileSync(join(home, '.zprofile'), 'utf8')
    expect(prof.split('\n').filter((l) => l === 'export PATH="$HOME/.local/bin:$PATH"')).toHaveLength(1)
    expect(prof.startsWith('# mine\n')).toBe(true)
    // the first run made the link; the second left it
    expect(readlinkSync(join(home, '.local', 'bin', 'tmux'))).toBe(join(home, '.local', 'talos-tmux', 'bin', 'tmux'))
    // a tmux of someone else's already there is not replaced
    const other = join(sb.root, 'other-home')
    mkdirSync(join(other, '.local', 'bin'), { recursive: true })
    writeFileSync(join(other, '.local', 'bin', 'tmux'), '#!/bin/sh\necho mine\n')
    const kept = sh(other)
    expect(kept.status).toBe(0)
    expect(kept.stdout).toContain('left alone')
    expect(readFileSync(join(other, '.local', 'bin', 'tmux'), 'utf8')).toBe('#!/bin/sh\necho mine\n')
  })

  it('an Intel Mac gets the osx-64 micromamba and its own checksum; with Homebrew it is brew install tmux, never run', async () => {
    const sb = sandbox()
    hide(sb, 'tmux')
    const intel = await run(sb, ['--dry-run'], { TALOS_FORCE_ARCH: 'x86_64' })
    expect(intel.code, intel.out).toBe(0)
    expect(intel.out).toContain('/download/2.10.0-0/micromamba-osx-64')
    expect(intel.out).toContain('8421462a1ef1df9f7acd114f9e2a24c1332ce4f4e29f44465b4acb44e2755172')
    put(sb, 'brew', `echo "brew $*" >> "${sb.log}"`)
    const brew = await run(sb, ['--dry-run'])
    expect(brew.code, brew.out).toBe(0)
    expect(brew.out).toContain('brew install tmux')
    expect(brew.out).not.toContain('micromamba')
    expect(calls(sb).filter((c) => c.startsWith('brew'))).toEqual([])
  })

  it('--no-app asks for none of the Mac app tools; --no-tmux goes on without tmux and says what that costs', async () => {
    const sb = sandbox()
    hide(sb, 'swift', 'xcode-select', 'tmux')
    const terminal = await run(sb, ['--dry-run', '--no-app'])
    expect(terminal.code, terminal.out).toBe(0)
    expect(terminal.out).toContain('Not needed for this terminal install')
    expect(terminal.out).not.toMatch(/Swift|micromamba|brew/)
    const app = sandbox()
    hide(app, 'tmux')
    const r = await run(app, ['--dry-run', '--no-tmux'])
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('tmux not checked (--no-tmux)')
  })

  it("a Mac without the tools: swift and Apple's git and python3 stubs are named and never run (each would open the install dialog)", async () => {
    const sb = sandbox()
    put(sb, 'xcode-select', 'echo "xcode-select: error: unable to get active developer directory" >&2; exit 2')
    put(sb, 'swift', `echo "swift $*" >> "${sb.log}"; echo "Apple Swift version 6.2"`)
    // Apple's stubs exist only on a Mac: on Linux /usr/bin/python3 is a link to a versioned python3 and /usr/bin/git the real git
    const stubs = process.platform === 'darwin' && existsSync('/usr/bin/python3') && existsSync('/usr/bin/git')
    if (stubs)
      for (const t of ['git', 'python3']) {
        hide(sb, t)
        symlinkSync(`/usr/bin/${t}`, join(sb.bin, t))
      }
    const r = await refused(sb) // refused: no swift call was recorded either
    if (stubs) {
      expect(r.list[0]).toMatch(/^git: (not found, or )?only Apple's stub/)
      expect(r.list[1]).toMatch(/^python3 3\.9 or newer: (not found \(.*Apple's stub|only Apple's stub)/)
    }
    expect(r.list.at(-1)).toMatch(/Command Line Tools with Swift .* not installed/)
  })

  it('a full-Xcode Mac: whatever folder xcode-select names, a swift that says 6.2+ passes, and /usr/bin/git is run as git', async () => {
    const sb = sandbox()
    put(sb, 'xcode-select', `case "$1" in -p) echo "${join(tmpdir(), 'no-such-developer-dir')}" ;; esac`)
    if (existsSync('/usr/bin/git')) {
      hide(sb, 'git')
      symlinkSync('/usr/bin/git', join(sb.bin, 'git'))
    }
    const r = await run(sb, ['--dry-run'], { HOME: join(sb.root, 'some-other-home') })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('found swift 6.2.1')
    expect(r.out).not.toContain("only Apple's stub")
  })
})
