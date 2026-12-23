// SETUP.md is the one guide a stranger's agent follows (audit gaps 1, 2, 5, 8, 11). Every command it names has to exist and accept
// the flags it shows, so this reads the document and checks each one against the real file: the root installer is run with
// --dry-run under a temporary HOME, `talos-app <sub>` against the CLI's own command list, script paths against the tree.
// gate-reads: SETUP.md README.md CLAUDE.md AGENTS.md docs/AGENT-GUIDE.md docs/SETUP.md install.sh kit/START-HERE.md kit/README.md kit/install.sh
// gate-reads: kit/scripts/stt.sh kit/scripts/talos-jobs.py kit/scripts/upgrade.sh kit/scripts/verify-install.sh kit/scripts/voice/setup.sh
// gate-reads: apps/bridge/scripts/install.sh apps/desktop/scripts/build-app.sh apps/desktop/scripts/make-signing-identity.sh
// gate-reads: apps/bridge/src/cli-main.ts apps/bridge/src/adopt.ts apps/bridge/src/schedules/cli.ts apps/bridge/src/rollback.ts
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const read = (p: string) => readFileSync(join(root, p), 'utf8')
const setup = read('SETUP.md')

const made: string[] = []
afterAll(() => {
  for (const d of made) {
    spawnSync('chmod', ['-R', 'u+w', d])
    rmSync(d, { recursive: true, force: true })
  }
})

/** Fenced code blocks and inline code spans, as lines/strings. */
const blocks = [...setup.matchAll(/```[a-z]*\n([\s\S]*?)```/g)].map((m) => m[1] as string)
const codeLines = blocks.flatMap((b) => b.split('\n')).map((l) => l.trim())
const inline = [...setup.replace(/```[\s\S]*?```/g, '').matchAll(/`([^`\n]+)`/g)].map((m) => m[1] as string)
const allCommands = [...codeLines, ...inline]

const stripComment = (l: string) => l.replace(/\s+#\s.*$/, '').trim()

describe('every ./install.sh in SETUP.md runs: --dry-run exits 0 under a temporary HOME', () => {
  const lines = [
    ...new Set(
      allCommands
        .map(stripComment)
        .filter((l) => l.startsWith('./install.sh'))
        .filter((l) => !/[<>]/.test(l)),
    ),
  ]

  const box = mkdtempSync(join(tmpdir(), 'setup-doc-'))
  made.push(box)
  const home = join(box, 'home')
  const bin = join(box, 'bin')
  mkdirSync(home)
  mkdirSync(bin)
  // Stubs for what a CI box may lack (the real claude, the Mac toolchain, tmux); real node, pnpm, bun, git and python3 stay on
  // PATH. The installer's pre-flight asks each its version, so each answers with one new enough (and nothing else).
  const stubs: Record<string, string> = {
    claude: 'case "$1" in --version) echo "2.1.330 (Claude Code)" ;; esac',
    swift: 'case "$1" in --version) echo "Apple Swift version 6.2.1 (swiftlang-6.2.1)" ;; esac',
    'xcode-select': 'case "$1" in -p) echo /Library/Developer/CommandLineTools ;; esac',
    tmux: 'case "$1" in -V) echo "tmux 3.5a" ;; esac',
    // the signing identity SETUP.md has the reader make before the first build
    security: 'echo "  1) 2222222222222222222222222222222222222222 \\"Talos Local Signing\\""',
  }
  for (const [t, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, t), `#!/bin/sh\n${body}\nexit 0\n`)
    chmodSync(join(bin, t), 0o755)
  }

  it('finds the installer commands the guide names', () => {
    expect(lines.length).toBeGreaterThanOrEqual(5)
    expect(lines).toContain('./install.sh --dry-run')
    expect(lines.some((l) => l.startsWith('./install.sh') && l.includes('--notify talos'))).toBe(true)
    expect(lines.some((l) => l.includes('--with-parakeet'))).toBe(true)
  })

  for (const line of lines) {
    it(line, () => {
      const args = line.split(/\s+/).slice(1)
      const r = spawnSync('bash', [join(root, 'install.sh'), ...args, '--dry-run'], {
        encoding: 'utf8',
        cwd: root,
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: home,
          // SETUP.md is written for an Apple Silicon Mac: the MLX voice options refuse any other CPU
          TALOS_INSTALL_OS: 'Darwin',
          TALOS_INSTALL_MEMSEARCH_DEFAULT: 'off', // a new agent's search downloads a venv and a model: not in tests
          TALOS_FORCE_ARCH: 'arm64',
          GIT_CONFIG_GLOBAL: '/dev/null',
        },
      })
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
      expect(r.stderr).not.toContain('unknown option')
    })
  }

  it('the --relay-url example in step 3 is accepted by the installer', () => {
    const r = spawnSync(
      'bash',
      [join(root, 'install.sh'), '--relay-url', 'https://relay.example.com', '--no-app', '--dry-run'],
      {
        encoding: 'utf8',
        cwd: root,
        env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null' },
      },
    )
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
    expect(r.stdout).toContain('--relay-url https://relay.example.com')
    expect(setup).toContain('--relay-url https://relay.example.com')
  })
})

describe('every `talos-app <command>` in SETUP.md is a real command that takes the flags shown', () => {
  const cliSource = read('apps/bridge/src/cli-main.ts')
  const cliCommands = new Set([...cliSource.matchAll(/case '([a-z-]+)':/g)].map((m) => m[1] as string))
  cliCommands.add('help')
  cliCommands.add('commands') // handled in talos.ts, which lists what an agent may run
  // flags are spread over the CLI and the per-command modules
  const flagSource = [
    cliSource,
    ...['adopt', 'lead', 'memory', 'schedules/cli', 'search', 'rollback'].flatMap((m) => {
      const f = `apps/bridge/src/${m}.ts`
      return existsSync(join(root, f)) ? [read(f)] : []
    }),
  ].join('\n')
  const uses = [
    ...allCommands
      .map(stripComment)
      .join('\n')
      .matchAll(/talos-app ([a-z][a-z-]*)([^\n`]*)/g),
  ]
    .map((m) => ({ sub: m[1] as string, rest: (m[2] as string).split(' -- ')[0] as string }))
    .filter((u) => !/^(command|entry|server|is|on|folder|folder\.)$/.test(u.sub))

  it('finds the commands the guide names', () => {
    const subs = new Set(uses.map((u) => u.sub))
    for (const s of [
      'help',
      'doctor',
      'enroll',
      'devices',
      'update',
      'memory',
      'search',
      'install-ask-rules',
      'schedules',
      'lead',
      'rollback',
      'report',
      'logs',
    ])
      expect(subs.has(s), s).toBe(true)
  })

  it('all of them exist', () => {
    expect([...new Set(uses.map((u) => u.sub))].filter((s) => !cliCommands.has(s))).toEqual([])
  })

  it('the --flags shown with them are ones the CLI knows', () => {
    const unknown: string[] = []
    for (const u of uses)
      for (const f of u.rest.match(/--[a-z][a-z-]*/g) ?? []) {
        if (!flagSource.includes(f.slice(2))) unknown.push(`talos-app ${u.sub} ${f}`)
      }
    expect(unknown).toEqual([])
  })
})

describe('every script path in SETUP.md exists and mentions the flags shown', () => {
  /** `~/talos-agent/scripts/x` is the kit's scripts folder, linked into the agent by the installer. */
  const toRepo = (p: string) => p.replace(/^(?:~|%s)\/talos-agent\/scripts\//, 'kit/scripts/')
  const pathRe = /((?:(?:~|%s)\/talos-agent\/scripts|apps|kit|plugins|scripts)\/[A-Za-z0-9_./-]+\.(?:sh|py|ts))/
  const uses: { path: string; line: string }[] = []
  for (const raw of allCommands.map(stripComment)) {
    const m = pathRe.exec(raw)
    if (m && !raw.includes('<')) uses.push({ path: toRepo(m[1] as string), line: raw })
  }
  // start-talos.sh does not exist in the repository: ./install.sh writes it into the agent folder (checked above)
  const generated = (p: string) => p.endsWith('start-talos.sh')

  it('finds the scripts the guide names', () => {
    const paths = new Set(uses.map((u) => u.path))
    for (const p of [
      'apps/bridge/scripts/install.sh',
      'kit/scripts/upgrade.sh',
      'kit/scripts/talos-jobs.py',
      'kit/scripts/verify-install.sh',
      'kit/scripts/voice/setup.sh',
      'apps/desktop/scripts/make-signing-identity.sh',
      'apps/desktop/scripts/build-app.sh',
      'kit/scripts/stt.sh',
    ])
      expect(paths.has(p), p).toBe(true)
  })

  it('all exist', () => {
    expect(uses.filter((u) => !generated(u.path) && !existsSync(join(root, u.path))).map((u) => u.path)).toEqual([])
  })

  it('each script source contains the --flags the guide gives it', () => {
    const bad: string[] = []
    for (const u of uses) {
      if (generated(u.path) || !existsSync(join(root, u.path))) continue
      const src = read(u.path)
      const after = u.line.slice(u.line.indexOf(u.path.split('/').pop() as string))
      for (const f of after.match(/--[a-z][a-z-]*/g) ?? []) if (!src.includes(f)) bad.push(`${u.path} ${f}`)
    }
    expect(bad).toEqual([])
  })
})
