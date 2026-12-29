// The pre-push hook's personal-data scan: it reads the commits that are pushed, each one and its message, never the files on disk.
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { bad, setup } from './pre-push-helpers.ts'

describe.concurrent('pre-push hook', () => {
  // A hit already on origin/main is not this push's commit, so the scan of the pushed commits does not blame it. The gate's
  // check of the whole tree still refuses the push: main itself must be clean (CI runs that same check).
  const notBlamed = (p: { code: number | null; err: string }) => {
    expect(p.code).not.toBe(0)
    expect(p.err).not.toContain('the personal-data check failed on commit')
    expect(p.err).toContain('gate: REFUSED: personal failed')
  }
  const put = (r: ReturnType<typeof setup>, f: string, t: string) => {
    mkdirSync(dirname(join(r.clone, f)), { recursive: true })
    writeFileSync(join(r.clone, f), t)
  }

  describe('the personal-data check reads what is pushed, not the working tree', () => {
    const refused = (p: { code: number | null; err: string }, r: ReturnType<typeof setup>) => {
      expect(p.code, p.err).not.toBe(0)
      expect(p.err).toContain('check-no-personal: FAILED')
      expect(r.git(r.origin, 'rev-parse', '--verify', '-q', 'feat').status).not.toBe(0) // it did not get there
    }
    it('a clean copy on disk does not hide a pushed commit that has the value (edited, or deleted, on disk)', async () => {
      const r = setup()
      r.install()
      r.change({ 'docs/a.md': `write to ${bad}\n` })
      writeFileSync(join(r.clone, 'docs/a.md'), 'clean on disk\n') // uncommitted edit
      refused(await r.push(), r)
      rmSync(join(r.clone, 'docs/a.md')) // deleted on disk
      refused(await r.push(), r)
    })
    const mainWithOldHit = async (r: ReturnType<typeof setup>) => {
      // origin/main gains a commit that holds a value (someone else's earlier push); this branch is then brought up to date with it.
      r.change({ 'apps/web/src/b.ts': '1\n' })
      expect((await r.push()).code).toBe(0) // feat is on origin now, so later pushes of it start from its remote tip
      r.ok(r.clone, 'checkout', '-q', 'main')
      put(r, 'docs/old.md', `write to ${bad}\n`)
      r.ok(r.clone, 'add', '-A')
      r.ok(r.clone, 'commit', '-qm', 'old hit on main')
      r.ok(r.clone, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
      r.ok(r.clone, 'checkout', '-q', 'feat')
    }
    it('a merge commit is scanned for the files it changes against every parent: a hand-made change in the merge is caught', async () => {
      const r = setup()
      r.install()
      await mainWithOldHit(r)
      r.ok(r.clone, 'merge', '-q', '--no-edit', 'main')
      put(r, 'docs/resolved.md', `write to ${bad}\n`)
      r.ok(r.clone, 'add', '-A')
      r.ok(r.clone, 'commit', '-q', '--amend', '--no-edit') // the merge commit itself now holds a new file
      const p = await r.push()
      expect(p.code).not.toBe(0)
      expect(p.err).toContain('docs/resolved.md')
    })
    it('a failed file listing stops the push; it does not read as an empty change', () => {
      const r = setup()
      r.install()
      r.change({ 'docs/a.md': 'fine\n' })
      // Lose the commit's tree object: `git log` still reads the commit, but listing its files fails.
      const tree = r.ok(r.clone, 'rev-parse', 'HEAD^{tree}')
      const obj = join(r.clone, '.git/objects', tree.slice(0, 2), tree.slice(2))
      chmodSync(obj, 0o644)
      rmSync(obj)
      rmSync(join(r.clone, 'node_modules'), { recursive: true }) // so nothing after the personal check can fail by itself
      // Run the hook itself (a push would fail on the missing object by itself and hide what the hook said).
      const head = r.ok(r.clone, 'rev-parse', 'HEAD')
      const p = spawnSync('bash', ['scripts/pre-push.sh'], {
        cwd: r.clone,
        env: r.env,
        input: `refs/heads/feat ${head} refs/heads/feat ${'0'.repeat(40)}\n`,
        encoding: 'utf8',
      })
      expect(p.status).not.toBe(0)
      expect(p.stderr).toContain('could not list the files of commit')
    })
  })

  describe('the personal-data scan on awkward pushes', () => {
    it('commits already on origin/main are skipped only when pushing to origin; another remote has not got them', async () => {
      const r = setup()
      r.install()
      r.change({ 'docs/old.md': `write to ${bad}\n` })
      r.ok(r.clone, 'update-ref', 'refs/remotes/origin/main', 'HEAD') // that commit is on origin/main
      r.change({ 'apps/web/src/b.ts': 'y\n' })
      const fork = join(r.T, 'fork.git')
      r.ok(r.T, 'init', '-q', '--bare', fork)
      r.ok(r.clone, 'remote', 'add', 'fork', fork)
      const p = await r.gitPush(r.clone, 'fork', 'HEAD:refs/heads/feat')
      expect(p.status, p.stderr).not.toBe(0)
      expect(p.stderr).toContain('docs/old.md')
      expect(p.stderr).toContain('the personal-data check failed on commit')
      notBlamed(await r.push()) // to origin, those commits are not this push's
    })
  })
})
