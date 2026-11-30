// The vitest leak guard (vitest.leak-guard.ts) is live: every project of the root config has it as a setup file, a test file that
// leaves process state changed fails at that file and names the leak, and one that restores what it changed passes. Each fixture
// runs in a child vitest (fixtures/*.fixture.ts never match a project's include, so the suite does not run them itself).
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const vitestBin = join(dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs')

function run(name: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0' }
  for (const k of Object.keys(env)) if (k === 'VITEST' || k.startsWith('VITEST_')) delete env[k]
  const r = spawnSync(
    process.execPath,
    [vitestBin, 'run', '--config', join(here, 'leak-fixtures/vitest.fixtures.config.ts'), `${name}.fixture.ts`],
    { cwd: here, env, encoding: 'utf8', timeout: 120_000 },
  )
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` }
}

describe('the vitest test leak guard', () => {
  it('is the last setup file of every project in the root config', async () => {
    // loaded by a variable path: this package's type check does not read the root config (its own types are the root's)
    const rootConfigPath = join(here, '../../../vitest.config.ts')
    const rootConfig = (await import(rootConfigPath)).default as { test?: { projects?: unknown[] } }
    const projects = (rootConfig.test?.projects ?? []) as { test?: { name?: string; setupFiles?: string[] } }[]
    expect(projects.map((p) => p.test?.name).sort()).toEqual(
      ['integrations', 'mobile', 'protocol', 'relay', 'scripts', 'testkit', 'web'].sort(),
    )
    for (const p of projects) expect(p.test?.setupFiles?.at(-1), p.test?.name).toMatch(/vitest\.leak-guard\.ts$/)
  })

  const cases: [string, string[]][] = [
    ['cwd', ['cwd changed']],
    ['env', ['env TZ', 'env LEAK_FIXTURE_NEW_KEY added']],
    ['timers', ['fake timers left on']],
  ]
  for (const [name, leaks] of cases) {
    it(`fails a file that leaves ${name} changed, naming the file and the leak`, () => {
      const { status, out } = run(name)
      expect(status).not.toBe(0)
      expect(out).toContain(`${name}.fixture.ts left process state changed`)
      for (const l of leaks) expect(out).toContain(l)
      expect(out).not.toContain('value-that-must-not-be-printed')
    })
  }

  it('passes a file that changes state in beforeAll and restores it in afterAll', () => {
    const { status, out } = run('restored')
    expect(out).not.toContain('left process state changed')
    expect(status).toBe(0)
  })
})
