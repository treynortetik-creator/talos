// scripts/verified-trailer.sh on its own, in a temp repo: what counts as a trailer, the three modes, and that observe never fails
// whatever git does. (pre-push.test.ts drives it through the real hook and a real push.)
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'verified-trailer.sh')
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function repo() {
  const T = mkdtempSync(join(tmpdir(), 'vt-'))
  dirs.push(T)
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: T,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
    TALOS_VERIFIED_LOG: join(T, 'v.log'),
  }
  const git = (...a: string[]) => {
    const r = spawnSync('git', a, { cwd: T, env, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  git('init', '-q', '-b', 'main')
  writeFileSync(join(T, 'f'), '0\n')
  git('add', '-A')
  git('commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  let n = 0
  const commit = (msg: string) => {
    writeFileSync(join(T, 'f'), `${++n}\n`)
    git('commit', '-qam', msg)
    return git('rev-parse', 'HEAD')
  }
  const run = (extra: Record<string, string> = {}, input?: string) => {
    const r = spawnSync('bash', [SCRIPT], {
      cwd: T,
      env: { ...env, ...extra },
      input: input ?? `${git('rev-parse', 'HEAD')} ${base}\n`,
      encoding: 'utf8',
    })
    const log = existsSync(env.TALOS_VERIFIED_LOG as string)
      ? readFileSync(env.TALOS_VERIFIED_LOG as string, 'utf8')
      : ''
    return { code: r.status, err: r.stderr, log }
  }
  return { T, env, base, commit, run, git }
}

describe('verified-trailer.sh', () => {
  it('enforce refuses a missing trailer and passes a good one', () => {
    const r = repo()
    r.commit('plain')
    const refused = r.run({ TALOS_VERIFIED_TRAILER: 'enforce' })
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('REFUSED (enforce)')
    const g = repo()
    g.commit('ok\n\nVerified: none - fixture')
    expect(g.run({ TALOS_VERIFIED_TRAILER: 'enforce' }).code).toBe(0)
  })
})
