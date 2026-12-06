// Every step of scripts/gate.sh that runs a tree's own test, lint or script code goes through twrap (the land broker's seatbelt,
// GATE_TEST_WRAP), and the gate's machinery is read from where the gate script lives, not from the tree under test. Read from the
// source, as the guards in scripts/gate-inputs.test.ts are: a new step that skips twrap fails here.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const gate = readFileSync(join(here, 'gate.sh'), 'utf8')

/** The statements of gate.sh: a backslash-continued line is one; comments and blank lines are dropped. */
function statements(src: string): string[] {
  const out: string[] = []
  let cur = ''
  for (const line of src.split('\n')) {
    if (/^\s*#/.test(line)) continue
    cur += cur ? ` ${line.trim()}` : line
    if (cur.endsWith('\\')) {
      cur = cur.slice(0, -1)
      continue
    }
    if (cur.trim()) out.push(cur.trim())
    cur = ''
  }
  return out
}

describe("gate.sh and the land broker's seatbelt", () => {
  const st = statements(gate).map((x) => x.replace(/ # .*$/, ''))
  const runsCode = (s: string) =>
    /((bun|node) -e |pnpm (-s )?(exec )?(vitest|typecheck|timing-lint)|bun (run|test)\b|playwright test|node_modules\/\.bin\/biome|node scripts\/(test-delta|size-report))/.test(
      s,
    )

  it('every vitest, bun, playwright, typecheck, lint, timing and test-delta command goes through twrap or a test step (which wraps it)', () => {
    const bad = st.filter(
      (s) =>
        runsCode(s) &&
        !/^(rec_|say |printf |\[ -x )/.test(s) &&
        !/(\btwrap\b|\btstep\b|\brstep\b)/.test(s) &&
        !/^\s*(if|elif)\b.*(\[ -f|\[ -d)/.test(s),
    )
    expect(bad, `steps that skip twrap:\n${bad.join('\n')}`).toEqual([])
    // and the steps that matter are really there (a regex that matched nothing would pass)
    const wrapped = st.filter((s) => runsCode(s))
    expect(wrapped.length).toBeGreaterThanOrEqual(10)
    for (const needle of [
      'typecheck',
      'biome check',
      'notices:check',
      'vitest run --project scripts scripts/size-budget',
      'timing-lint',
      'test-delta',
      'size-report.ts --warn',
      'vitest related',
      'test-parallel',
      'bun test',
      'playwright test',
    ])
      expect(
        st.some((s) => s.includes(needle) && /(twrap|tstep|rstep)/.test(s)),
        needle,
      ).toBe(true)
  })

  it('the size warning lines print after the size step and can never refuse the gate (the 1,000-line cap is a warning)', () => {
    const sizeAt = st.findIndex((s) => /^step size /.test(s))
    const warnAt = st.findIndex((s) => s.includes('size-report.ts --warn'))
    expect(sizeAt).toBeGreaterThan(-1)
    expect(warnAt).toBeGreaterThan(sizeAt)
    const warn = st[warnAt] ?? ''
    expect(warn).toMatch(/twrap node scripts\/size-report\.ts --warn/)
    expect(warn).not.toMatch(/\b(refuse|step|tstep|rstep)\b/)
    expect(warn).toMatch(/\|\| say /) // a failure to list is said, never a refusal
  })

  it('the test steps and twrap itself live in the pinned script: no `scripts/gate*.sh` or gate/ file is read from the tree under test', () => {
    const bad = st.filter(
      (s) =>
        /(^|[ "(=])(\.\/)?scripts\/(gate[A-Za-z-]*\.sh|gate\/|talos-machine\.sh|heavy-lock\.sh|check-no-personal\.sh|tmp-sweep\.sh)/.test(
          s,
        ) && !/\$GS|say |refuse |echo |FAST_WHY=/.test(s),
    )
    expect(bad, bad.join('\n')).toEqual([])
    expect(gate).toContain('GS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"')
  })

  it('gate-push.sh reads the gate and its helpers the same way', () => {
    const push = statements(readFileSync(join(here, 'gate-push.sh'), 'utf8'))
    const bad = push.filter(
      (s) =>
        /(bash|\.|cat|perl) +"?(\.\/)?scripts\/(gate|path-fold|talos-machine|ci-alert|swift-race)/.test(s) &&
        !/\$GS/.test(s),
    )
    expect(bad, bad.join('\n')).toEqual([])
  })
})
