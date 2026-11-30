// The bridge leak guard (test/preload-leak-guard.ts) is live: a test file that leaves process state changed fails at that file and
// names the leak; a file that changes it in beforeAll and restores it in afterAll passes. Each fixture runs in a child `bun test`
// (the fixtures have no .test in their names, so the suite never runs them itself), under the same preload as this file.
import { describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const BRIDGE = dirname(dirname(fileURLToPath(import.meta.url)))

// each child gets a temp folder of its own: a run removes the folder it runs in when it ends (test/run-tmp.ts), and a shared one
// would be this parent's
function runFixture(name: string) {
  const tmp = mkdtempSync(join(tmpdir(), 'talos-leak-guard-'))
  const r = spawnSync(process.execPath, ['test', `./test/leak-fixtures/${name}.fixture.ts`], {
    cwd: BRIDGE,
    env: { ...process.env, TMPDIR: tmp },
    encoding: 'utf8',
    timeout: 60_000,
  })
  rmSync(tmp, { recursive: true, force: true })
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` }
}

describe('the bridge test leak guard', () => {
  const cases: [string, string[]][] = [
    ['cwd', ['cwd changed']],
    ['env', ['env HOME changed (the home folder)', 'env LEAK_FIXTURE_NEW_KEY added']],
    ['clock', ['clock moved 20 s ahead']],
    ['timers', ['Date.now replaced', 'fake timers left on (setTimeout replaced)']],
  ]
  for (const [name, leaks] of cases) {
    it(`fails a file that leaves ${name} changed, naming the file and the leak`, () => {
      const { status, out } = runFixture(name)
      expect(status).not.toBe(0)
      expect(out).toContain(`test/leak-fixtures/${name}.fixture.ts left process state changed`)
      for (const l of leaks) expect(out).toContain(l)
      expect(out).not.toContain('value-that-must-not-be-printed')
    })
  }

  it('passes a file that changes state in beforeAll and restores it in afterAll', () => {
    const { status, out } = runFixture('restored')
    expect(out).not.toContain('left process state changed')
    expect(status).toBe(0)
  })
})
