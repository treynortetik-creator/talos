// doctor and a claude_path that leads nowhere (#2090): the row, the suggestion found without running a wrapper, and the fix.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { bridgeChildEnv, t } from '@talos-app/testkit'
import { loadEnv } from '../src/config.ts'
import { claudePathCheck, fixClaudePath } from '../src/doctor-claude-path.ts'
import { tempHome } from './helpers.ts'

/** A program that is no shell script (so it is a final program, not a wrapper) and records every argv it gets. */
const FINAL = `#!${process.execPath}
import { appendFileSync } from 'node:fs'
appendFileSync(import.meta.path + '.argv', JSON.stringify(process.argv.slice(2)) + '\\n')
console.log('2.1.304 (Claude Code)')
`

const links: string[] = []
afterEach(() => {
  for (const l of links.splice(0)) {
    try {
      unlinkSync(l)
    } catch {}
  }
})

function scene() {
  const root = realpathSync(tempHome())
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const lib = join(root, 'lib', 'claude-code')
  for (const d of [home, bin, lib]) mkdirSync(d, { recursive: true })
  const env = loadEnv({ TALOS_APP_HOME: home, HOME: home })
  const config = (claude_path: string, extra: Record<string, unknown> = {}) =>
    writeFileSync(join(home, 'supervisor.json'), JSON.stringify({ agent_dir: home, claude_path, ...extra }))
  const program = (path: string, body = FINAL, mode = 0o755) => {
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, body)
    chmodSync(path, mode)
    return path
  }
  const argvOf = (path: string) =>
    existsSync(`${path}.argv`)
      ? readFileSync(`${path}.argv`, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l))
      : []
  const check = (path = bin, seams = {}) =>
    claudePathCheck(
      env,
      { PATH: path, HOME: home },
      { platform: 'linux', wsl: false, approved: () => ({ refused: 'none' }), ...seams },
    )
  return { root, home, bin, lib, env, config, program, argvOf, check }
}

describe('doctor: the claude_path row', () => {
  test('a missing path, a folder, a dangling link and a file that is not executable each give a FAIL row that names it and why', async () => {
    const s = scene()
    const final = s.program(join(s.lib, 'claude'))
    symlinkSync(final, join(s.bin, 'claude'))
    links.push(join(s.bin, 'claude'))
    const dir = join(s.root, 'a-folder')
    mkdirSync(dir)
    const dangling = join(s.root, 'dangling')
    symlinkSync(join(s.root, 'nowhere'), dangling)
    links.push(dangling)
    const plain = s.program(join(s.root, 'plain'), 'x', 0o644)
    for (const [bad, why] of [
      [join(s.root, 'gone', 'claude'), 'is not there'],
      [dir, 'is a folder'],
      [dangling, 'link to something that is not there'],
      [plain, 'is not executable'],
    ] as const) {
      s.config(bad)
      const row = await s.check()
      expect(row).toMatchObject({ level: 'FAIL', name: 'Claude path' })
      expect(row?.detail).toContain(bad)
      expect(row?.detail).toContain(why)
      expect(row?.detail).toContain(`talos-app doctor --fix-claude-path ${final}`)
    }
  })

  test('no row for a working path, auto, a bare name, no supervisor.json, or on a Mac', async () => {
    const s = scene()
    const final = s.program(join(s.lib, 'claude'))
    expect(await s.check()).toBeNull()
    s.config(final)
    expect(await s.check()).toBeNull()
    s.config('auto')
    expect(await s.check()).toBeNull()
    s.config('claude')
    expect(await s.check()).toBeNull()
    s.config(join(s.root, 'gone'))
    expect(await s.check(s.bin, { platform: 'darwin' })).toBeNull()
    expect(await s.check(s.bin)).not.toBeNull()
  })

  test('a distro wrapper is read, never run: the suggestion is the file it execs, and only `--version` is ever run', async () => {
    const s = scene()
    const final = s.program(join(s.lib, 'claude'))
    const marker = join(s.root, 'wrapper-ran')
    s.program(join(s.bin, 'claude'), `#!/bin/sh\n# the distro's launcher\ntouch ${marker}\nexec ${final} "$@"\n`)
    s.config(join(s.root, 'gone'))
    const row = await s.check()
    expect(row?.detail).toContain(`--fix-claude-path ${final}`)
    expect(row?.detail).toContain(join(s.bin, 'claude'))
    expect(existsSync(marker)).toBe(false)
    expect(s.argvOf(final)).toEqual([['--version']])
  })

  // The shapes on the fleet box: an account dispatcher first on PATH (a relative command plus an argument), then the distro's
  // root-owned wrapper with its exports (#2090 review R1-1, R1-3, R1-5)
  const fleet = (s: ReturnType<typeof scene>, wrapperMode = 0o755) => {
    const real = join(s.root, 'lib', 'claude-code', 'claude')
    const final = s.program(real)
    const usr = join(s.root, 'usr-bin')
    mkdirSync(usr, { recursive: true })
    chmodSync(usr, 0o755)
    const wrapper = s.program(
      join(usr, 'claude'),
      `#!/bin/bash\nexport DISABLE_UPDATES=1\nexport DISABLE_INSTALLATION_CHECKS=1\nexec ${final} "$@"\n`,
      wrapperMode,
    )
    const marker = join(s.root, 'dispatcher-ran')
    s.program(join(s.bin, 'claude'), `#!/bin/bash\ntouch ${marker}\nexec omarchy-agent-account-exec claude "$@"\n`)
    s.config(join(s.root, 'gone'))
    return { final, wrapper, marker, path: `${s.bin}:${usr}` }
  }

  test('the real fleet shapes: a dispatcher first is skipped and noted, and a root-owned wrapper after it is the suggestion', async () => {
    const s = scene()
    const f = fleet(s)
    const row = await s.check(f.path, { rootUid: process.getuid?.() })
    expect(row?.detail).toContain(`--fix-claude-path ${f.wrapper}`)
    expect(row?.detail).not.toContain(`--fix-claude-path ${f.final}`)
    expect(row?.detail).toContain(`${join(s.bin, 'claude')} is a script and Talos cannot tell what it runs`)
    expect(existsSync(f.marker)).toBe(false)
    // the wrapper is run once, for `--version`, after its text was read and checked; it hands that to the program
    expect(s.argvOf(f.final)).toEqual([['--version']])
  })

  test('a user-owned copy of the same wrapper gives the real binary instead, never a file the owner can rewrite', async () => {
    const s = scene()
    const f = fleet(s)
    const row = await s.check(f.path)
    expect(row?.detail).toContain(`--fix-claude-path ${f.final}`)
    expect(row?.detail).not.toContain(`--fix-claude-path ${f.wrapper}`)
  })

  test('a root-owned wrapper that does more than export and exec, or sits in a writable folder, is not suggested itself', async () => {
    const s = scene()
    const f = fleet(s)
    writeFileSync(f.wrapper, `#!/bin/bash\necho hi\nexec ${f.final} "$@"\n`)
    expect((await s.check(f.path, { rootUid: process.getuid?.() }))?.detail).toContain(`--fix-claude-path ${f.final}`)
    writeFileSync(f.wrapper, `#!/bin/bash\nexport A=1\nexec ${f.final} "$@"\n`)
    chmodSync(join(f.wrapper, '..'), 0o775)
    expect((await s.check(f.path, { rootUid: process.getuid?.() }))?.detail).toContain(`--fix-claude-path ${f.final}`)
    chmodSync(join(f.wrapper, '..'), 0o755)
    expect((await s.check(f.path, { rootUid: process.getuid?.() }))?.detail).toContain(`--fix-claude-path ${f.wrapper}`)
  })

  test('a dispatcher (exec "$var") is followed to the next claude on PATH, past itself', async () => {
    const s = scene()
    const other = join(s.root, 'bin2')
    const final = s.program(join(other, 'claude'))
    s.program(join(s.bin, 'claude'), '#!/bin/bash\nreal=$(pick)\nexec "$real" "$@"\n')
    s.config(join(s.root, 'gone'))
    const row = await s.check(`${s.bin}:${other}`)
    expect(row?.detail).toContain(`--fix-claude-path ${final}`)
    expect(s.argvOf(final)).toEqual([['--version']])
  })

  test('a script whose last line is not a plain exec is refused, not guessed', async () => {
    const s = scene()
    s.program(join(s.bin, 'claude'), '#!/bin/sh\ncd /tmp && exec /bin/true "$@" | cat\n')
    s.config(join(s.root, 'gone'))
    const row = await s.check()
    expect(row?.detail).toContain('is a script and Talos cannot tell what it runs; set claude_path by hand')
    expect(row?.detail).not.toContain('--fix-claude-path')
  })

  test('a loop of wrappers, a world-writable target and a FIFO are refused with no suggestion', async () => {
    const s = scene()
    const a = join(s.bin, 'claude')
    const b = join(s.lib, 'claude')
    s.program(a, `#!/bin/sh\nexec ${b} "$@"\n`)
    s.program(b, `#!/bin/sh\nexec ${a} "$@"\n`)
    s.config(join(s.root, 'gone'))
    expect((await s.check())?.detail).toContain('leads back to itself')
    const open = s.program(b, FINAL, 0o777)
    chmodSync(open, 0o777)
    expect((await s.check())?.detail).toContain('can be changed by someone else')
    expect(s.argvOf(open)).toEqual([])
    unlinkSync(b)
    expect(Bun.spawnSync(['mkfifo', b]).exitCode).toBe(0)
    const row = await s.check()
    expect(row?.detail).toContain('is not a regular file')
    expect(row?.detail).not.toContain('--fix-claude-path')
  })

  test('the approval note: WSL names the tray, plain Linux names root only when a launch was approved, and none otherwise', async () => {
    const s = scene()
    const final = s.program(join(s.lib, 'claude'))
    symlinkSync(final, join(s.bin, 'claude'))
    links.push(join(s.bin, 'claude'))
    s.config(join(s.root, 'gone'))
    const wsl = await s.check(s.bin, { wsl: true })
    expect(wsl?.detail).toContain(
      'approve it again from the Talos tray, Approve this change.... Until then the supervisor will not answer Main’s start questions itself.',
    )
    const root = await s.check(s.bin, { approved: () => ({ fingerprint: 'a'.repeat(64), parts: {} }) })
    expect(root?.detail).toContain('This changes the approved launch: approve it again as root')
    expect(root?.detail).not.toContain('Talos tray')
    expect((await s.check())?.detail).not.toContain('approved launch')
  })

  test('a path naming one version gets the update warning; one without a version does not', async () => {
    const s = scene()
    const versioned = s.program(join(s.root, 'share', 'claude', 'versions', '2.1.304', 'claude'))
    s.program(join(s.bin, 'claude'), `#!/bin/sh\nexec ${versioned} "$@"\n`)
    s.config(join(s.root, 'gone'))
    expect((await s.check())?.detail).toContain('names one version; an update that removes it stops Main again.')
    const plain = scene()
    plain.program(join(plain.bin, 'claude'))
    plain.config(join(plain.root, 'gone'))
    expect((await plain.check())?.detail).not.toContain('names one version')
  })
})

describe('doctor --fix-claude-path (in process)', () => {
  test('writes claude_path only, keeps the mode, leaves no temp file, and says what changed', async () => {
    const s = scene()
    const final = s.program(join(s.lib, 'claude'))
    symlinkSync(final, join(s.bin, 'claude'))
    links.push(join(s.bin, 'claude'))
    const gone = join(s.root, 'gone')
    s.config(gone, { workers: true, env: { A: 'b' }, args: ['--x'] })
    const file = join(s.home, 'supervisor.json')
    chmodSync(file, 0o640)
    const before = JSON.parse(readFileSync(file, 'utf8'))
    const r = await fixClaudePath(
      s.env,
      final,
      { PATH: s.bin, HOME: s.home },
      { platform: 'linux', wsl: false, approved: () => ({ refused: 'none' }) },
    )
    expect(r).toMatchObject({ ok: true })
    expect(r.ok && r.lines[0]).toBe(`claude_path is now ${final} (was ${gone})`)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ ...before, claude_path: final })
    expect(statSync(file).mode & 0o7777).toBe(0o640)
    expect(readdirSync(s.home).filter((n) => n.endsWith('.tmp'))).toEqual([])
  })
})

test(
  'doctor --json and --fix-claude-path through the real CLI',
  async () => {
    const s = scene()
    const final = s.program(join(s.lib, 'claude'))
    s.program(join(s.bin, 'claude'), `#!/bin/sh\nexec ${final} "$@"\n`)
    const gone = join(s.root, 'gone', 'claude')
    const file = join(s.home, 'supervisor.json')
    const cli = async (...args: string[]) => {
      const argv = [process.execPath, join(import.meta.dir, '../src/cli.ts'), ...args]
      const proc = Bun.spawn(argv, {
        cwd: s.home,
        // a clean env (base {}): nothing of this machine's PATH or session reaches the child
        env: bridgeChildEnv(argv, { HOME: s.home, TALOS_APP_HOME: s.home, PATH: s.bin, TALOS_TEST_ROOT: s.root }, {})
          .env,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [code, out, err] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      return { code, out, err }
    }
    s.config(gone, { workers: true, env: { A: 'b' }, session: { id: null } })
    chmodSync(file, 0o640)
    const original = readFileSync(file)
    const rows = JSON.parse((await cli('doctor', '--json')).out).checks as Array<{
      name: string
      level: string
      detail: string
    }>
    const row = rows.find((r) => r.name === 'Claude path')
    // The check is Linux-only by design (on a Mac the app's own repair owns it): elsewhere there is no row, and the fix
    // refuses without touching the file.
    if (process.platform !== 'linux') {
      expect(row).toBeUndefined()
      const off = await cli('doctor', '--fix-claude-path', final)
      expect(off.code).toBe(1)
      expect(`${off.out}${off.err}`).toContain('works on Linux only')
      expect(readFileSync(file).equals(original)).toBe(true)
      return
    }
    expect(row).toMatchObject({ level: 'FAIL' })
    expect(row?.detail).toContain(`--fix-claude-path ${final}`)
    // only this test's own PATH was searched: nothing of the machine's own claude is named
    expect(row?.detail).not.toContain('/usr/')

    // refused, file unchanged: a different path, a symlinked supervisor.json
    const other = s.program(join(s.root, 'other', 'claude'))
    for (const bad of [other, `${final}/`]) {
      const r = await cli('doctor', '--fix-claude-path', bad)
      expect(r.code, r.err).toBe(1)
      expect(readFileSync(file).equals(original)).toBe(true)
    }
    // --fix-claude-path runs alone: any other doctor flag refuses before anything is written
    for (const extra of ['--json', '--deep', '--no-kit']) {
      const r = await cli('doctor', '--fix-claude-path', final, extra)
      expect(r.code, r.out).toBe(1)
      expect(r.err).toContain('--fix-claude-path runs alone')
      expect(readFileSync(file).equals(original)).toBe(true)
    }
    const real = join(s.root, 'real.json')
    writeFileSync(real, original)
    unlinkSync(file)
    symlinkSync(real, file)
    links.push(file)
    const viaLink = await cli('doctor', '--fix-claude-path', final)
    expect(viaLink.code, viaLink.out).toBe(1)
    expect(readFileSync(real).equals(original)).toBe(true)
    unlinkSync(file)
    writeFileSync(file, original, { mode: 0o640 })
    chmodSync(file, 0o640)

    const ok = await cli('doctor', '--fix-claude-path', final)
    expect(ok.code, ok.err).toBe(0)
    expect(ok.out).toContain(`claude_path is now ${final} (was ${gone})`)
    expect(ok.out).toContain('talos-app supervise start')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ ...JSON.parse(original.toString()), claude_path: final })
    expect(statSync(file).mode & 0o7777).toBe(0o640)
    expect(readdirSync(s.home).filter((n) => n.endsWith('.tmp'))).toEqual([])

    // a working claude_path: refused again, unchanged
    const after = readFileSync(file)
    const again = await cli('doctor', '--fix-claude-path', final)
    expect(again.code).toBe(1)
    expect(readFileSync(file).equals(after)).toBe(true)
  },
  t(60_000),
)
