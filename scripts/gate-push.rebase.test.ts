// Part of what was gate-push.test.ts (helpers: gate-push-helpers.ts).
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fakeTool } from './fake-tool'
import { setup, TYPECHECK } from './gate-push-helpers'

// The rebase-clean pass (lead-approved): the gate passed, main moved, the rebase was clean, and no new commit touches a file of this
// change or a gate-wide input (scripts/gate-wide-inputs.txt, the part of scripts/gate-inputs.txt that changes how every test runs). Then only the cheap checks run, and the push says so, in its output and in
// <cache>/logs/rebase-pass.tsv with the main commits it skipped a full gate over. Any overlap: the full gate, as before. However
// often it is refused, no gate of it goes ahead of queued CI: only a checked red-main gate does (HEAVY_LOCK_JUMP).
describe('the rebase-clean pass', () => {
  const passLog = (r: ReturnType<typeof setup>) => {
    const f = join(r.T, 'cache/logs/rebase-pass.tsv')
    return existsSync(f)
      ? readFileSync(f, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => l.split('\t'))
      : []
  }

  it('no shared file, no gate input: cheap checks only, pushed, and the skipped commits are in the output and the log', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const p = r.gatePush({ ON_TYPECHECK: r.otherPushes('apps/web/src/other.ts') })
    expect(p.code, p.err).toBe(0)
    const other = r.ok(r.origin, 'rev-parse', '--short=7', 'main~1')
    expect(p.err).toMatch(new RegExp(`rebase-clean pass: .*1 main commit\\(s\\).*${other}`))
    expect(r.calls().filter((x) => x.startsWith('pnpm exec vitest related'))).toHaveLength(1) // one full gate, no second
    expect(r.calls().filter((x) => x === TYPECHECK)).toHaveLength(2) // and the cheap checks after the rebase
    // the full gate is a push gate for the heavy lock (HEAVY_LOCK_PUSH: it waits behind CI like any gate)
    const pushed = readFileSync(`${r.T}/calls.log.push`, 'utf8').split('\n')
    expect(pushed.filter((x) => x.startsWith('pnpm exec vitest related'))).toHaveLength(1)
    expect(r.ok(r.origin, 'log', '-2', '--format=%s', 'main').split('\n')).toEqual(['change', 'other'])
    const rows = passLog(r)
    expect(rows).toHaveLength(1)
    const row = rows[0] as string[]
    expect(row[1]).toBe('cyclops')
    expect(row[2]).toBe('pass')
    expect(row[3]).toBe(r.ok(r.origin, 'rev-parse', 'main'))
    expect(row[4]).toContain(other)
  })

  it('a new commit to a file of this change (a clean rebase): refused, the full gate again, logged as refused', () => {
    const r = setup()
    // a file both sides edit, far apart, so the rebase is clean
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n')
    r.ok(r.other, 'pull', '-q')
    r.change(r.other, { 'apps/web/src/m.ts': `${lines}\n` })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    r.ok(r.clone, 'pull', '-q', '--rebase', 'origin', 'main')
    r.change(r.clone, { 'apps/web/src/m.ts': `${lines.replace('line 0', 'mine')}\n` })
    const theirs = `cd '${r.other}' && git pull -q && perl -pi -e 's/line 11/theirs/' apps/web/src/m.ts && git commit -qam other && git push -q origin HEAD:main`
    const p = r.gatePush({ ON_TYPECHECK: theirs })
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('need the touched set again')
    expect(p.err).toContain('changes apps/web/src/m.ts, a file of this change')
    expect(r.calls().filter((x) => x.startsWith('pnpm exec vitest related'))).toHaveLength(2)
    expect(passLog(r).map((x) => x[2])).toEqual(['refused'])
  })

  it.each(['.githooks/zz-extra', 'apps/web/package.json', 'apps/web/tsconfig.json'])(
    'a new commit to a gate-wide input (.githooks/, a package.json, a tsconfig): refused, the full gate again: %s',
    (f) => {
      // not scripts/gate.sh itself: the other machine's commit writes plain text into the file, and the gate that runs again is it

      const r = setup()
      r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
      const p = r.gatePush({ ON_TYPECHECK: r.otherPushes(f) })
      expect(p.code, `${f}: ${p.err}`).toBe(0)
      expect(p.err, f).toContain(`changes ${f}, a gate-wide input`)
      expect(
        r.calls().filter((x) => x.startsWith('pnpm exec vitest related')),
        f,
      ).toHaveLength(2)
    },
  )

  it('a new commit to a script this change also touches: still refused, the full gate again', () => {
    const r = setup()
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n')
    r.ok(r.other, 'pull', '-q')
    r.change(r.other, { 'scripts/helper.sh': `${lines}\n` })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    r.ok(r.clone, 'pull', '-q', '--rebase', 'origin', 'main')
    r.change(r.clone, { 'scripts/helper.sh': `${lines.replace('line 0', 'mine')}\n` })
    const theirs = `cd '${r.other}' && git pull -q && perl -pi -e 's/line 11/theirs/' scripts/helper.sh && git commit -qam other && git push -q origin HEAD:main`
    const p = r.gatePush({ ON_TYPECHECK: theirs })
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('changes scripts/helper.sh, a file of this change')
    expect(p.err).toContain('need the touched set again')
    expect(passLog(r).map((x) => x[2])).toEqual(['refused'])
  })

  it.each(['scripts/gate-inputs.txt', 'scripts/gate-wide-inputs.txt'])(
    'a new main commit that loosens a list is judged by the list the gate passed on: refused: %s',
    (list) => {
      const r = setup()
      r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
      const loosen = `cd '${r.other}' && git pull -q && printf '^nothing$\\n' > ${list} && git commit -qam other && git push -q origin HEAD:main`
      const p = r.gatePush({ ON_TYPECHECK: loosen })
      expect(p.code, p.err).toBe(0)
      expect(p.err).toContain(`changes ${list}, a gate-wide input`)
      expect(r.calls().filter((x) => x.startsWith('pnpm exec vitest related'))).toHaveLength(2)
    },
  )

  it('no gate-wide list on the main the gate passed on: fails closed (the full gate again)', () => {
    const r = setup()
    r.ok(r.clone, 'rm', '-q', 'scripts/gate-wide-inputs.txt')
    r.ok(r.clone, 'commit', '-qm', 'no list')
    r.ok(r.clone, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const p = r.gatePush({ ON_TYPECHECK: r.otherPushes('apps/web/src/other.ts') })
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('no gate-wide list')
    expect(r.calls().filter((x) => x.startsWith('pnpm exec vitest related'))).toHaveLength(2)
  })

  // The readers of the combined files (this change's and the new main commits'): the pass runs every test that `gate.sh --readers`
  // reports for them, since a code file's readers (a doc test that cites test names) are planned for no code change.
  /** main holds a doc test that cites a relay test by file name; this change renames a test in that relay file. */
  const citedByDoc = (r: ReturnType<typeof setup>) => {
    r.ok(r.other, 'pull', '-q')
    r.change(r.other, {
      'apps/relay/test/auth/enroll.test.ts': "it('old name', () => {})\n",
      'scripts/doc.test.ts': "const src = readFileSync(join(root, 'apps/relay/test/auth', 'enroll.test.ts'), 'utf8')\n",
    })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    r.ok(r.clone, 'pull', '-q', '--rebase', 'origin', 'main')
    r.change(r.clone, { 'apps/relay/test/auth/enroll.test.ts': "it('new name', () => {})\n" })
  }
  // the readers run as `vitest run <test files>`; the gate's own size step is `vitest run --project scripts ...`
  const readerRuns = (r: ReturnType<typeof setup>) =>
    r.calls().filter((x) => x.startsWith('pnpm exec vitest run ') && !x.includes('--project'))
  const relatedRuns = (r: ReturnType<typeof setup>) => r.calls().filter((x) => x.startsWith('pnpm exec vitest related'))

  it('a renamed test name a doc test cites, and an unrelated main commit: the pass runs the doc test and refuses when it fails', () => {
    const r = setup()
    citedByDoc(r)
    const p = r.gatePush({ ON_TYPECHECK: r.otherPushes('apps/web/src/other.ts'), READERS_FAIL: 'scripts/doc.test.ts' })
    expect(p.code, p.err).toBe(0)
    expect(readerRuns(r)).toContain('pnpm exec vitest run scripts/doc.test.ts')
    expect(p.err).toContain('need the touched set again')
    expect(p.err).toContain(
      'a test that reads files of this change or of the new main commits failed (scripts/doc.test.ts)',
    )
    expect(relatedRuns(r)).toHaveLength(2) // the full gate again
    expect(passLog(r).map((x) => x[2])).toEqual(['refused'])
  })

  /** The bridge suite runs under bun: a stand-in that says nothing for --version and -e, and writes down a run or a test. */
  const stubBun = (r: ReturnType<typeof setup>) =>
    fakeTool(
      join(r.T, 'bin'),
      'bun',
      '#!/bin/sh\ncase "$1" in\n  --version) echo 1.4.4 ;;\n  -e) echo 3.51.0 ;;\n  run | test) echo "bun $*" >> "$CALLS" ;;\nesac\nexit 0\n',
    )

  it("both this change and main's new commits reach the bridge suite (bridge src, and a bridge test): the full gate again", () => {
    const r = setup()
    stubBun(r)
    r.change(r.clone, { 'apps/bridge/src/mine.ts': 'export const x = 1\n' })
    const p = r.gatePush({ ON_TYPECHECK: r.otherPushes('apps/bridge/test/theirs.test.ts') })
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain("both this change and main's new commits reach the bridge suite")
    expect(p.err).toContain('need the touched set again')
    expect(passLog(r).map((x) => x[2])).toEqual(['refused'])
  })

  it('gate.sh --readers failing (no test file to search) fails closed: the full gate again, with the reason', () => {
    const r = setup()
    r.ok(
      r.clone,
      'rm',
      '-q',
      'apps/web/test/placeholder.test.ts',
      'scripts/tmp-sweep.test.ts',
      'scripts/setup-docs-public.test.ts',
      'scripts/pane-strings.test.ts',
    )
    r.ok(r.clone, 'commit', '-qm', 'no tests at all')
    r.ok(r.clone, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const p = r.gatePush({ ON_TYPECHECK: r.otherPushes('apps/web/src/other.ts') })
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('which tests read these files could not be told (gate.sh --readers failed): fails closed')
    expect(relatedRuns(r)).toHaveLength(2)
    expect(passLog(r).map((x) => x[2])).toEqual(['refused'])
  })
})
