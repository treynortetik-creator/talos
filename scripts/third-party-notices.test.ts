// Every production dependency of the shipped apps (apps/web, and the Capacitor packages in apps/mobile) must be named in
// THIRD_PARTY_NOTICES.md. Reads two files, builds nothing. The full list of what the web bundle really contains comes
// from a build: `node scripts/third-party-web.ts --check` (see that script).
// gate-reads: THIRD_PARTY_NOTICES.md apps/web/package.json apps/mobile/package.json apps/web/src/lib/*.ts packages/protocol/src/sdk-host.ts apps/bridge/src/sdk-thread/options.ts
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const notices = readFileSync(join(ROOT, 'THIRD_PARTY_NOTICES.md'), 'utf8')

function prodDeps(app: string): string[] {
  const j = JSON.parse(readFileSync(join(ROOT, app, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
  }
  return Object.entries(j.dependencies ?? {})
    .filter(([, range]) => !range.startsWith('workspace:'))
    .map(([name]) => name)
}

describe('THIRD_PARTY_NOTICES.md', () => {
  it.each([...prodDeps('apps/web'), ...prodDeps('apps/mobile')])('names the production dependency %s', (name) => {
    expect(notices, `${name} is a production dependency but THIRD_PARTY_NOTICES.md never names it`).toContain(name)
  })

  // A file taken or ported from T3 Code (MIT) keeps T3's wording, so it must say where from (a header in its first lines) and be
  // listed in the "Adapted code" table here. Any file that starts with such a header is found by git grep and checked both ways.
  const t3Headers = (): { file: string; head: string }[] => {
    const out = execFileSync('git', ['grep', '-lIE', '(Adapted|Ported|Taken) from t3code', '--', '.'], {
      cwd: ROOT,
      encoding: 'utf8',
    }).split('\n')
    return out
      .filter(Boolean)
      .map((file) => ({ file, head: readFileSync(join(ROOT, file), 'utf8').split('\n').slice(0, 3).join('\n') }))
      .filter((f) => /^\s*(\/\/|#|\*|\/\*)\s*(Adapted|Ported|Taken) from t3code /m.test(f.head))
  }

  it('lists every file with a T3 header, and each header names a commit and the licence', () => {
    const found = t3Headers()
    expect(found.map((f) => f.file)).toContain('packages/protocol/src/sdk-host.ts')
    expect(found.map((f) => f.file)).toContain('apps/bridge/src/sdk-thread/options.ts')
    for (const { file, head } of found) {
      expect(notices, `${file} has a T3 header but no row in the "Adapted code" table`).toContain(`\`${file}\``)
      expect(head, `${file}: the header names no commit`).toMatch(/commit [0-9a-f]{8,40}/)
      expect(head, `${file}: the header names no licence`).toMatch(/T3 Tools Inc\./)
      expect(head, `${file}: the header does not point at the notices`).toContain('THIRD_PARTY_NOTICES.md')
    }
  })

  it('every "Adapted code" row for a T3 file names a file that exists', () => {
    const rows = notices.split('\n').filter((l) => l.includes('github.com/pingdotgg/t3code'))
    expect(rows.length).toBeGreaterThan(0)
    for (const r of rows) {
      const path = /^\| `([^`]+)`/.exec(r)?.[1]
      expect(path, `a T3 row without a path: ${r.slice(0, 60)}`).toBeTruthy()
      expect(existsSync(join(ROOT, path as string)), `${path} is in the notices but not in the tree`).toBe(true)
    }
  })

  it('keeps the generated section between its markers', () => {
    expect(notices).toContain('<!-- BEGIN bundled-npm')
    expect(notices).toContain('<!-- END bundled-npm -->')
  })
})
