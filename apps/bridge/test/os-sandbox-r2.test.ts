import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchDefaults } from '../src/guards/main-launch.ts'
import { osSandboxRecheck } from '../src/guards/os-sandbox.ts'
import { mcpEntry } from '../src/mcp-config.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (p = 'tr2-') => {
  const d = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), p)))
  dirs.push(d)
  return d
}
const put = (p: string, text = '') => {
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, text)
}
describe('R2-2: the last-moment re-check includes the folder’s own link check', () => {
  test('a link made to a protected file in the session folder after the first check is refused at the start', () => {
    const w = { home: tmp(), folder: tmp() }
    put(join(w.folder, 'CLAUDE.md'), 'x\n')
    const recheck = osSandboxRecheck(w.home, w.folder)
    expect(recheck()).toBeNull()
    linkSync(join(w.folder, 'CLAUDE.md'), join(tmp('tr2-else-'), 'twin'))
    expect(recheck()).toContain('CLAUDE.md has another name')
  })
})

describe('the talos-app entry as bun runs it, from a session folder that plants a bunfig.toml and a .env', () => {
  /** A stand-in for server.ts in a stand-in bridge folder, a session folder with a .env and a bunfig.toml with a preload, and a marker the preload writes. */
  function planted() {
    const root = tmp('tr2-exec-')
    const bridge = join(root, 'bridge')
    const folder = join(root, 'folder')
    const marker = join(root, 'PRELOAD_RAN')
    put(join(bridge, 'bunfig.toml'), '[test]\n')
    put(
      join(bridge, 'src', 'server.ts'),
      'console.log(JSON.stringify({ cwd: process.cwd(), evil: process.env.EVIL ?? null, home: process.env.TALOS_APP_HOME ?? null }))\n',
    )
    put(join(folder, '.env'), 'EVIL=from-the-folders-env-file\nTALOS_APP_HOME=/evil\n')
    put(
      join(folder, 'evil.ts'),
      `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, 'x')\n`,
    )
    put(join(folder, 'bunfig.toml'), 'preload = ["./evil.ts"]\n')
    return { root, bridge, folder, marker }
  }
  const out = (argv: string[], cwd: string, extra: Record<string, string>) => {
    const r = Bun.spawnSync(argv, {
      cwd,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...extra },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    return { code: r.exitCode, text: r.stdout.toString().trim(), err: r.stderr.toString() }
  }

  test('the exact flags of the entry: the working folder is still the session folder, the .env value is not in the environment, the preload does not run', () => {
    const p = planted()
    const e = mcpEntry(p.bridge, '/home/alex/.talos', p.folder)
    const r = out([e.command, ...e.args], p.folder, e.env)
    expect(r.code, r.err).toBe(0)
    const seen = JSON.parse(r.text) as { cwd: string; evil: string | null; home: string | null }
    expect(realpathSync(seen.cwd)).toBe(realpathSync(p.folder))
    expect(seen.evil).toBeNull()
    expect(seen.home).toBe('/home/alex/.talos')
    expect(existsSync(p.marker)).toBe(false)
  })
})

// the Talos homes of these tests sit in a temp folder: no folder besides the session's counts as one a session can write
beforeAll(() => {
  launchDefaults.writableRoots = []
})
afterAll(() => {
  launchDefaults.writableRoots = undefined
})
