// gate.sh --push --approved <sha>: a landing pushes exactly the sha that was approved, or nothing (helpers: gate-push-helpers.ts).
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fakeTool } from './fake-tool'
import { setup } from './gate-push-helpers'

describe('gate.sh --push --approved', () => {
  /** A repo with one change committed on top of main: the approved sha, and what main and the gate did. */
  const approved = () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const sha = r.ok(r.clone, 'rev-parse', 'HEAD')
    const main = () => r.ok(r.origin, 'rev-parse', 'main')
    const push = (e: Record<string, string> = {}) => r.gatePush(e, ['--approved', sha])
    return { ...r, sha, main, push }
  }
  /** A git for gate-push.sh (GATE_GIT): <arms> are sh case arms over its arguments, for what happens around one call. */
  const gitShim = (T: string, arms: string) => {
    const git = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
    fakeTool(T, 'gate-git', `#!/bin/sh\nGIT='${git}'\ncase "$*" in\n${arms}\nesac\nexec "$GIT" "$@"\n`)
    return { GATE_GIT: join(T, 'gate-git') }
  }
  /** <before> and <after> run around the push to main: what the script cannot see. */
  const aroundThePush = (T: string, before: string, after = ':') =>
    gitShim(T, `push*":refs/heads/main") ${before}; "$GIT" "$@"; rc=$?; [ $rc != 0 ] || { ${after}; }; exit $rc ;;`)
  /** <run> happens once between the look at HEAD and the sha the run takes (red_prune's ls-remote sits there). */
  const afterTheHeadCheck = (T: string, run: string) => gitShim(T, `ls-remote*refs/locks/red-main/*) ${run} ;;`)

  // main taken back by one commit: a plain push of the approved sha would still fast-forward, and undo that
  it('main changed between the last look and the push: the push does not go through, exit 6', () => {
    const r = approved()
    r.ok(r.clone, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    const under = r.ok(r.origin, 'rev-parse', 'main~1')
    r.change(r.clone, { 'apps/web/src/c.ts': 'z\n' })
    const sha = r.ok(r.clone, 'rev-parse', 'HEAD')
    const back = aroundThePush(r.T, `git -C '${r.origin}' update-ref refs/heads/main ${under}`)
    const p = r.gatePush(back, ['--approved', sha])
    expect(p.code, p.err).toBe(6)
    expect(p.err).toContain(`main moved to ${under}; the approval was for ${sha}`)
    expect(r.main()).toBe(under)
  })

  it('a commit made after the HEAD check: not taken as the sha to push, main untouched', () => {
    const r = approved()
    const was = r.main()
    const p = r.push(afterTheHeadCheck(r.T, `"$GIT" commit -q --allow-empty -m sneaked`))
    expect(p.code, p.err).toBe(1)
    expect(p.err).toContain('HEAD moved while the gate ran')
    expect(r.main()).toBe(was)
  })
})
