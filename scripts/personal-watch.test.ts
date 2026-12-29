import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  type Env,
  FAKE,
  hits,
  noValue,
  pass,
  RULE,
  s12,
  setup,
  snapshot,
  stateText,
  tmpEmpty,
} from './personal-watch-fixture'

const log = (e: Env) => readFileSync(join(e.cache, 'hits.log'), 'utf8')

describe.concurrent('personal-watch.sh', () => {
  it('reports each new hit on main and on branches once per ref, with file:line, no value and no ref name', async () => {
    const e = setup()
    const before = snapshot(e)
    const first = await pass(e)
    expect(first.code).toBe(0)
    expect(hits(first.out)).toEqual([])

    // a leak on main with a clean commit on top (both new first-parent commits are checked), and one on a new handoff branch
    const leak = e.commit({ 'src/leak.ts': `const x = 1\nconst org = '${FAKE}'\n` })
    e.commit({ 'src/ok.ts': 'export const ok = true\n' })
    e.push()
    e.git(e.dev, 'checkout', '-q', '-b', 'handoff/zebratoken')
    const h1 = e.commit({ 'docs/n.md': `# notes\n${FAKE}\n` })
    e.push('handoff/zebratoken')
    const r1 = await pass(e)
    expect(r1.code).toBe(1)
    const onMain = `main@${s12(leak)} ${s12(leak)} src/leak.ts:2 ${RULE}`
    const onBranch = `branch@${s12(h1)} ${s12(h1)} docs/n.md:2 ${RULE}`
    expect(hits(r1.out).sort()).toEqual([`personal-watch: HIT ${onBranch}`, `personal-watch: HIT ${onMain}`])
    const logged = log(e).trimEnd().split('\n')
    expect(logged.map((l) => l.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ /, '')).sort()).toEqual([onBranch, onMain])
    noValue(r1.out + r1.err + log(e))

    // the branch moved with a second leak: only that one is new
    const h2 = e.commit({ 'docs/m.md': `a\nb\nc\n${FAKE}\n` })
    e.push('handoff/zebratoken')
    const r2 = await pass(e)
    expect(hits(r2.out)).toEqual([`personal-watch: HIT branch@${s12(h2)} ${s12(h2)} docs/m.md:4 ${RULE}`])

    // R1-6: the branch lands on main as it is: the same commits, but another ref, so main reports them too, once
    e.push('handoff/zebratoken:main')
    const r3 = await pass(e)
    expect(r3.code).toBe(1)
    expect(hits(r3.out).sort()).toEqual(
      [
        `personal-watch: HIT main@${s12(h1)} ${s12(h1)} docs/n.md:2 ${RULE}`,
        `personal-watch: HIT main@${s12(h2)} ${s12(h2)} docs/m.md:4 ${RULE}`,
      ].sort(),
    )
    const quiet = await pass(e)
    expect(quiet.code).toBe(0)
    expect(quiet.out).not.toContain('HIT')

    // R1-3: no ref name in any output or state file
    const all = r1.out + r2.out + r3.out + stateText(e)
    expect(all).not.toContain('zebratoken')
    expect(all).not.toContain('handoff')

    // the owner's checkout was never touched, and no temp folder is left
    expect(snapshot(e)).toEqual(before)
    tmpEmpty(e)
  })

  // R1-2: a main commit whose check fails never pins the mark and never goes quiet
  it('keeps a failed main commit on an unchecked list, checks later commits, says so every pass and exits 2', async () => {
    const e = setup()
    await pass(e)
    e.git(e.dev, 'checkout', '-q', '-b', 'side')
    e.commit({ 's1.md': '1\n' })
    e.commit({ 's2.md': '2\n' })
    const inside = e.commit({ 's3.md': `${FAKE}\n` })
    e.git(e.dev, 'checkout', '-q', 'main')
    e.git(e.dev, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side')
    const merge = e.git(e.dev, 'rev-parse', 'HEAD')
    const later = e.commit({ 'later.md': `${FAKE}\n` })
    e.push()
    const tight = { CHECK_MAX_COMMITS: '2', PERSONAL_WATCH_ERROR_EVERY: '0' }
    const r1 = await pass(e, [], tight)
    expect(r1.code).toBe(2)
    expect(r1.out).toContain(
      `personal-watch: ERROR the check of main@${s12(merge)} failed (exit 2: check-ref-personal: more than 2 commits in the range; give a base)`,
    )
    expect(hits(r1.out)).toEqual([`personal-watch: HIT main@${s12(later)} ${s12(later)} later.md:1 ${RULE}`])
    // again: the error is said again (ERROR_EVERY 0), the later hit is not repeated
    const r2 = await pass(e, [], tight)
    expect(r2.code).toBe(2)
    expect(r2.out).toContain(`ERROR the check of main@${s12(merge)} failed`)
    expect(hits(r2.out)).toEqual([])
    // inside the rate limit it is quiet on screen, but the exit still says something is unchecked
    const r3 = await pass(e, [], { CHECK_MAX_COMMITS: '2' })
    expect(r3.code).toBe(2)
    expect(r3.out).not.toContain('ERROR')
    // fixed: the commit is checked, its hit reported, and it leaves the list
    const r4 = await pass(e)
    expect(r4.code).toBe(1)
    expect(hits(r4.out)).toEqual([`personal-watch: HIT main@${s12(merge)} ${s12(inside)} s3.md:1 ${RULE}`])
    expect(readFileSync(join(e.cache, 'unchecked'), 'utf8')).toBe('')
    expect((await pass(e)).code).toBe(0)
  })
})
