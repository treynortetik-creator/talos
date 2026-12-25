// The root ./install.sh: kit flags, the bridge step, vaults and relay hosts. Harness: root-install-harness.ts.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { firstInstall, REPO, run, runAside, sandbox, snapshot } from './root-install-harness.ts'

vi.setConfig({ testTimeout: scaled(180_000) }) // whole installs

const STUB_CHRONOS = join(REPO, 'kit', 'scripts', 'fixtures', 'fake-chronos')
const RELAY = 'https://relay.example.test'

describe('root install.sh: what is refused (exit 2) as the flags are read, with nothing written and no step printed', () => {
  const swapped = REPO.replace(/[A-Za-z]+$/, (m) =>
    [...m].map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join(''),
  )
  const url = (u: string) => ['--relay-url', u]
  const CASES: [string, string, string[][]][] = [
    ['a flag the kit does not have', 'unknown option', [['--with-teleportation']]],
    [
      'a flag whose value is missing, or is the next flag',
      'needs a value',
      [['--with-vault'], ['--agent-dir', '--yes'], ['--relay-url', '--yes'], ['--notify', '--no-app']],
    ],
    // Chronos comes with every Mac install: only an install that leaves it out (the --no-chronos test switch) refuses them
    [
      'a Chronos-only flag on an install without Chronos',
      'only does something with Chronos',
      [['--notify', 'talos'], ['--no-jobs'], ['--no-load'], ['--chronos-path', STUB_CHRONOS]],
    ],
    [
      'a relay url that is not a bare https origin',
      'must be a bare https origin',
      [
        url('http://relay.example.test'),
        url('relay.example.test'),
        url(`${RELAY}/app`),
        url(`${RELAY}/?x=1`),
        url(`${RELAY}#frag`),
        url('https://user:pw@example.com'),
        url(`${RELAY};x`),
        url('https://relay example.test'),
        url('https://a..example.com'),
        url('https://example.com.'),
        url('https://-a.example.com'),
      ],
    ],
    ['a relay port outside 1 to 65535', 'from 1 to 65535', [url(`${RELAY}:65536`), url(`${RELAY}:00000/`)]],
    [
      // a clone can be pushed; on a case-insensitive volume the same folder spelled in other letters is refused too
      'a vault inside the clone',
      'inside this clone',
      ['vault', './vault', join(REPO, 'vault2'), REPO, ...(existsSync(swapped) ? [join(swapped, 'zz-vault')] : [])].map(
        (v) => ['--with-vault', v],
      ),
    ],
  ]
  it.concurrent.each(CASES)('%s', async (_name, says, all) => {
    const sb = sandbox()
    const before = snapshot(sb.home)
    for (const flags of all) {
      const r = await runAside(sb, ['--yes', '--no-app', '--no-chronos', ...flags])
      expect(r.code, `${flags.join(' ')}\n${r.out}`).toBe(2)
      expect(r.stderr, flags.join(' ')).toContain(says)
      expect(r.stdout, flags.join(' ')).toBe('')
    }
    expect(snapshot(sb.home)).toEqual(before)
    for (const v of ['vault', 'vault2']) expect(existsSync(join(REPO, v)), v).toBe(false)
  })
})

describe('root install.sh: dry runs, which change nothing', () => {
  it('every flag the kit docs quote reaches the kit, and a vault folder is not made', () => {
    const sb = sandbox()
    const before = snapshot(sb.home)
    const flags =
      '--with-memory-search --embed-model small --with-reranker --with-voice --with-qwen-voice --with-parakeet'
    const more = '--with-diarize --global-pointer --allow-synced-folder --allow-protected-folder'
    const vault = join(sb.home, 'private-agent-vault')
    const r = run(sb, ['--dry-run', '--with-vault', vault, ...`${flags} ${more}`.split(' ')])
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain(`${flags} ${more}`)
    expect(r.out).toContain(`--with-vault ${join(realpathSync(sb.home), 'private-agent-vault')}`)
    expect(snapshot(sb.home)).toEqual(before)
  })

  it('the last port, a leading zero (not octal) and one trailing slash are a relay address', () => {
    for (const [given, used] of [
      [`${RELAY}:65535/`, `${RELAY}:65535`],
      [`${RELAY}:08443`, `${RELAY}:08443`],
    ] as const) {
      const r = run(sandbox(), ['--no-app', '--dry-run', '--relay-url', given])
      expect(r.code, `${given}: ${r.out}`).toBe(0)
      expect(r.out).toContain(`--relay-url ${used} `)
    }
  })

  // the kit's refusal for a folder that is not empty says "let Talos set this one aside": the root script takes the flag that does it
  it("a folder that is not Talos's is refused with the exact command that sets it aside, and that flag reaches the kit", () => {
    const sb = sandbox()
    mkdirSync(sb.agent, { recursive: true })
    writeFileSync(join(sb.agent, 'mine.txt'), 'my own notes\n')
    const no = run(sb, ['--dry-run', '--no-app'])
    expect(no.code, no.out).toBe(1)
    expect(no.out).toContain('./install.sh --move-existing-aside')
    const r = run(sb, ['--dry-run', '--no-app', '--move-existing-aside'])
    expect(r.code, r.out).toBe(0)
    expect(r.out).toMatch(/kit\/install\.sh .*--move-existing-aside/)
    expect(readFileSync(join(sb.agent, 'mine.txt'), 'utf8')).toBe('my own notes\n')
  })

  it("on an existing agent it runs the kit's dry run too, so a bad --notify and a folder of somebody's own as the vault fail it", () => {
    const { sb, first } = firstInstall(['--no-app', '--yes'])
    expect(first.code).toBe(0)
    const chronos = ['--with-chronos', '--chronos-path', STUB_CHRONOS]
    const notify = run(sb, ['--dry-run', '--no-app', ...chronos, '--notify', 'slack'])
    expect(notify.code).not.toBe(0)
    expect(notify.out).toContain('--notify must be')
    expect(existsSync(join(sb.home, '.config', 'chronos'))).toBe(false)
    const vault = join(sb.home, 'notes')
    mkdirSync(vault)
    writeFileSync(join(vault, 'mine.txt'), 'Alex Example keeps notes here\n')
    const foreign = run(sb, ['--dry-run', '--no-app', '--with-vault', vault])
    expect(foreign.code).not.toBe(0)
    expect(foreign.out).toContain('is not empty')
  })

  it('a vault inside any git work tree that has a remote is refused, self-hosted too', () => {
    const sb = sandbox()
    const repo = join(sb.home, 'work')
    mkdirSync(repo)
    spawnSync('git', ['init', '-q'], { cwd: repo })
    spawnSync('git', ['remote', 'add', 'origin', 'https://git.example.com/alex/notes.git'], { cwd: repo })
    const r = run(sb, ['--dry-run', '--no-app', '--with-vault', join(repo, 'vault')])
    expect(r.code).not.toBe(0)
    expect(r.out).toContain('has a remote')
  })

  it('an old ~/my-agent and no ~/talos-agent: stops and asks instead of creating a second agent', () => {
    const sb = sandbox()
    const old = join(sb.home, 'my-agent')
    mkdirSync(old)
    writeFileSync(join(old, '.talos-version'), 'version=1.0.0\n')
    const r = run(sb, ['--no-app', '--yes'])
    expect(r.code).toBe(1)
    expect(r.out).toContain('--agent-dir ~/my-agent')
    expect(existsSync(sb.agent)).toBe(false)
    // choosing on purpose goes ahead as before
    expect(run(sb, ['--no-app', '--dry-run', '--agent-dir', old]).code).toBe(0)
  })

  // #1099: a command the installer prints is meant to be pasted, so the shell must read the folder as one word, whatever the name holds
  it('the printed Start and bridge commands keep an odd agent folder name as one argument', () => {
    const sb = sandbox()
    const name = "it's my cost$HOME"
    const r = run(sb, ['--dry-run', '--no-app', '--agent-dir', join(sb.home, name)])
    expect(r.code, r.out).toBe(0)
    // what a shell makes of a printed command (the note after the command starts at the first run of spaces and a bracket)
    const words = (cmd: string) =>
      spawnSync('bash', ['-c', `for a in ${cmd.split(/\s{3,}\(/)[0]}; do printf '%s\\n' "$a"; done`], {
        encoding: 'utf8',
      }).stdout.split('\n')
    const start = r.out.split('\n').find((l) => l.trim().startsWith('Start:')) ?? ''
    expect(words(start.trim().slice('Start:'.length))[0]?.endsWith(`/${name}/start-talos.sh`), start).toBe(true)
    const bridge = r.out.split('\n').filter((l) => l.includes('bash apps/bridge/scripts/install.sh --agent-dir'))
    expect(bridge.length, r.out).toBeGreaterThan(0)
    for (const l of bridge) {
      const w = words(l.slice(l.indexOf('bash apps/')))
      expect(w[w.indexOf('--agent-dir') + 1]?.endsWith(`/${name}`), l).toBe(true)
    }
  })
})

describe('root install.sh: a real install with a vault, notifications and a relay', () => {
  it('makes them, into a folder whose parents were not there; run again it keeps the vault, and the relay step keeps its key', () => {
    const sb = sandbox()
    writeFileSync(join(sb.bin, 'talos-app'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(sb.bin, 'talos-app'), 0o755)
    const agent = join(sb.home, 'a', 'b', 'agent')
    const vault = join(sb.home, 'private-agent-vault')
    const base = ['--agent-dir', agent, '--with-vault', vault]
    const dry = run(sb, [...base, '--dry-run', '--no-app'])
    expect(dry.code, dry.out).toBe(0)
    expect(existsSync(join(sb.home, 'a'))).toBe(false)
    const r = run(sb, [...base, '--yes', '--with-chronos', '--no-load', '--notify', 'talos'])
    expect(r.code, r.out).toBe(0)
    expect(existsSync(join(vault, 'CLAUDE.md'))).toBe(true)
    expect(readFileSync(join(sb.home, '.config', 'talos', 'talos-app-bin'), 'utf8').trim()).toBe(
      join(sb.bin, 'talos-app'),
    )
    const cfg = JSON.parse(readFileSync(join(sb.home, '.config', 'chronos', 'config.json'), 'utf8'))
    const notify = join(sb.home, '.config', 'talos', 'notify', 'talos.sh')
    expect(cfg.notify).toBe(/\s/.test(notify) ? `'${notify}'` : notify) // a spaced path is stored single-quoted
    // the closing hints: one line each, and the bridge command for this folder, since no relay was given
    const lines = r.out.split('\n')
    expect(lines.filter((l) => /Mac app:|First run:/.test(l))).toHaveLength(2)
    expect(lines.some((l) => l.includes('Start:') && l.includes('start-talos.sh'))).toBe(true)
    expect(r.out).toMatch(
      /apps\/bridge\/scripts\/install\.sh --agent-dir \S+\/a\/b\/agent --relay-url https:\/\/<your relay host>/,
    )
    const bridgeEnv = join(sb.home, '.config', 'talos', 'app', 'bridge.env')
    expect(existsSync(bridgeEnv)).toBe(false)
    writeFileSync(join(vault, 'my-note.md'), 'a note that must survive\n')
    const key = () => {
      const again = run(sb, [...base, '--no-app', '--yes', '--relay-url', RELAY])
      expect(again.code, again.out).toBe(0)
      return /BRIDGE_PUBKEY=\S+/.exec(again.out)?.[0]
    }
    const made = key()
    expect(made).toBeDefined()
    expect(readFileSync(bridgeEnv, 'utf8')).toContain(`TALOS_APP_RELAY_URL=${RELAY}`)
    expect(key()).toBe(made)
    expect(readFileSync(join(vault, 'my-note.md'), 'utf8')).toBe('a note that must survive\n')
  })
})
