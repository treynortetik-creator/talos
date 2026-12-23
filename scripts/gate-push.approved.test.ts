// gate.sh --push --approved <sha>: a landing pushes exactly the sha that was approved, or nothing (helpers: gate-push-helpers.ts).
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { fakeTool } from './fake-tool'
import { setup } from './gate-push-helpers'
import { groupLimited } from './gate-test-env'

describe('gate.sh --push --approved', () => {
  /** A repo with one change committed on top of main: the approved sha, and what main and the gate did. */
  const approved = () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const sha = r.ok(r.clone, 'rev-parse', 'HEAD')
    const main = () => r.ok(r.origin, 'rev-parse', 'main')
    const push = (e: Record<string, string> = {}) => r.gatePush(e, ['--approved', sha])
    const gates = () => r.calls().filter((x) => x.startsWith('pnpm exec vitest related')).length
    return { ...r, sha, main, push, gates }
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

  it('main still under the approved sha: exactly that sha is pushed, and main is compared with it afterwards', () => {
    const r = approved()
    const p = r.push()
    expect(p.code, p.err).toBe(0)
    expect(r.main()).toBe(r.sha)
    expect(p.err).toContain(`origin/main is the approved ${r.sha}`)
  })

  it('main moved before the gate: no gate, no rebase, nothing pushed, exit 6', () => {
    const r = approved()
    r.change(r.other, { 'apps/web/src/other.ts': 'o\n' })
    r.ok(r.other, 'push', '-q', 'origin', 'HEAD:main')
    const moved = r.main()
    const p = r.push()
    expect(p.code, p.err).toBe(6)
    expect(p.err).toContain(`main moved to ${moved}; the approval was for ${r.sha}`)
    expect(r.gates()).toBe(0)
    expect(r.main()).toBe(moved)
    expect(r.ok(r.clone, 'rev-parse', 'HEAD')).toBe(r.sha)
  })

  it('main moved during the gate: no rebase, nothing pushed, exit 6', () => {
    const r = approved()
    const p = r.push({ ON_TYPECHECK: r.otherPushes('apps/web/src/other.ts') })
    expect(p.code, p.err).toBe(6)
    expect(p.err).toContain(`main moved to ${r.main()}; the approval was for ${r.sha}`)
    expect(r.ok(r.origin, 'log', '-1', '--format=%s', 'main')).toBe('other')
    expect(r.ok(r.clone, 'rev-parse', 'HEAD')).toBe(r.sha)
    expect(r.lease()).toBe('')
  })

  it('HEAD is not the approved sha: refused before the gate, nothing pushed', () => {
    const r = approved()
    const was = r.main()
    r.change(r.clone, { 'apps/web/src/c.ts': 'z\n' })
    const p = r.push()
    expect(p.code, p.err).toBe(1)
    expect(p.err).toContain(`not the approved ${r.sha}`)
    expect(r.gates()).toBe(0)
    expect(r.main()).toBe(was)
  })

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

  it('main is not the approved sha after the push: a failure that says so', () => {
    const r = approved()
    const under = r.main()
    const p = r.push(aroundThePush(r.T, ':', `git -C '${r.origin}' update-ref refs/heads/main ${under}`))
    expect(p.code, p.err).toBe(7)
    expect(p.err).toContain(`pushed ${r.sha}, but origin/main is ${under}`)
  })

  it('a commit made after the HEAD check: not taken as the sha to push, main untouched', () => {
    const r = approved()
    const was = r.main()
    const p = r.push(afterTheHeadCheck(r.T, `"$GIT" commit -q --allow-empty -m sneaked`))
    expect(p.code, p.err).toBe(1)
    expect(p.err).toContain('HEAD moved while the gate ran')
    expect(r.main()).toBe(was)
  })

  it('a switch to an older branch after the HEAD check: main does not lose a commit', () => {
    const r = approved()
    r.ok(r.clone, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    r.change(r.clone, { 'apps/web/src/c.ts': 'z\n' })
    const sha = r.ok(r.clone, 'rev-parse', 'HEAD')
    const was = r.main()
    const p = r.gatePush(afterTheHeadCheck(r.T, `"$GIT" checkout -q -b older HEAD~2`), ['--approved', sha])
    expect(p.code, p.err).toBe(1)
    expect(r.main()).toBe(was)
  })

  it('--approved=<sha>, even after the remote and branch: refused, never the rebasing path', () => {
    const r = approved()
    const was = r.main()
    const p = r.gatePush({}, ['origin', 'main', `--approved=${r.sha}`])
    expect(p.code, p.err).toBe(1)
    expect(p.err).toContain('as two words')
    expect(r.calls()).toEqual([])
    expect(r.main()).toBe(was)
  })

  it('the push lands but git reports a failure: main is the approved sha, exit 0', () => {
    const r = approved()
    const p = r.push(aroundThePush(r.T, ':', 'exit 1'))
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain(`origin/main is the approved ${r.sha}`)
    expect(r.main()).toBe(r.sha)
  })

  it('the push fails and main cannot be read: the result is unknown, exit 7', () => {
    const r = approved()
    const p = r.push(
      gitShim(
        r.T,
        `push*":refs/heads/main") : >"$CALLS.failed"; exit 1 ;;
ls-remote*refs/heads/main) [ ! -e "$CALLS.failed" ] || exit 128 ;;`,
      ),
    )
    expect(p.code, p.err).toBe(7)
    expect(p.err).toContain('the result is unknown')
  })

  it.each([
    { fails: 1, code: 0, says: 'checked: origin/main is the approved' },
    { fails: 9, code: 7, says: 'could not be fetched to confirm it' },
  ])('the fetch after the push fails $fails time(s): tried again, exit $code', ({ fails, code, says }) => {
    const r = approved()
    const p = r.push(
      gitShim(
        r.T,
        `push*":refs/heads/main") "$GIT" "$@"; rc=$?; : >"$CALLS.pushed"; exit $rc ;;
fetch*) if [ -e "$CALLS.pushed" ]; then echo x >>"$CALLS.fetches"; [ $(wc -l <"$CALLS.fetches") -gt ${fails} ] || exit 1; fi ;;`,
      ),
    )
    expect(p.code, p.err).toBe(code)
    expect(p.err).toContain(says)
    expect(r.main()).toBe(r.sha)
  })

  it('it landed and main has moved on since: said so, exit 7', () => {
    const r = approved()
    const on = `cd '${r.other}' && git pull -q && git commit -q --allow-empty -m later && git push -q origin HEAD:main`
    const p = r.push(aroundThePush(r.T, ':', on))
    expect(p.code, p.err).toBe(7)
    expect(p.err).toContain(`${r.sha} landed, and origin/main has moved on to ${r.main()} since`)
  })

  it('an untracked file that is not ignored: refused before the gate', () => {
    const r = approved()
    const was = r.main()
    writeFileSync(join(r.clone, 'apps/web/src/forgotten.ts'), 'f\n')
    const p = r.push()
    expect(p.code, p.err).toBe(1)
    expect(p.err).toContain('untracked files')
    expect(r.gates()).toBe(0)
    expect(r.main()).toBe(was)
  })

  it('push.followTags is on: no tag goes along with the approved sha', () => {
    const r = approved()
    r.ok(r.clone, 'config', 'push.followTags', 'true')
    r.ok(r.clone, 'tag', '-a', '-m', 'a note', 'along', r.sha)
    const p = r.push()
    expect(p.code, p.err).toBe(0)
    expect(r.ok(r.origin, 'tag', '-l')).toBe('')
  })

  it('with --full: the full gate runs, and exactly the approved sha is pushed', () => {
    const r = approved()
    const p = r.gatePush({}, ['--approved', r.sha, '--full'])
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('the full gate (--full)')
    expect(r.main()).toBe(r.sha)
  })

  it('a value that is not a known full sha, or the option without --push or with --from: refused at once', () => {
    const r = approved()
    const was = r.main()
    const refused = (args: string[], why: string) => {
      const p = r.gatePush({}, args)
      expect(p.code, `${args.join(' ')}: ${p.err}`).toBe(1)
      expect(p.err).toContain(why)
      expect(r.calls()).toEqual([])
    }
    refused(['--approved', r.sha.slice(0, 12)], 'full 40-character sha')
    refused(['--approved', 'f'.repeat(40)], 'no commit here')
    refused(['--approved', ''], 'full 40-character sha')
    refused(['--approved'], 'full 40-character sha')
    refused(['--approved', r.sha, '--from', 'origin/handoff/titan/x'], 'does not go with --from')
    const alone = spawnSync(...groupLimited(scaled(60_000) / 1000, ['bash', 'scripts/gate.sh', '--approved', r.sha]), {
      cwd: r.clone,
      env: r.env,
      encoding: 'utf8',
    })
    expect(alone.status, alone.stderr).toBe(64)
    expect(alone.stderr).toContain('--approved goes with --push')
    expect(r.main()).toBe(was)
  })
})
