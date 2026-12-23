// scripts/gate-inputs.txt: the gate's own inputs, in ONE place. gate-push.sh's rebase-clean pass (a gate that passed, main moved,
// the rebase was clean and the new commits touch nothing of this change) pushes after the cheap checks only, and only when no new
// commit touches a file listed here. It must fail closed: anything under scripts/ or .github/workflows/ counts, so a gate file
// added later is an input with no edit to the list.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { gateTestEnv } from './gate-test-env'

const here = dirname(fileURLToPath(import.meta.url))
const LIST = join(here, 'gate-inputs.txt')
// the same match gate-push.sh makes (grep -E -f), so the test speaks for the script, not for a JS regex dialect
const inputs = (paths: string[]) => {
  const r = spawnSync('bash', ['-c', `grep -E -f <(grep -v '^#' "$1" | grep -v '^[[:space:]]*$')`, 'x', LIST], {
    input: `${paths.join('\n')}\n`,
    env: gateTestEnv(), // nothing from a gate this may run inside
    encoding: 'utf8',
  })
  expect(r.status === 0 || r.status === 1, r.stderr).toBe(true) // 2 would be a pattern grep cannot read
  return r.stdout.split('\n').filter(Boolean)
}

describe('scripts/gate-inputs.txt: what the gate itself runs on', () => {
  it('every file gate.sh and gate-push.sh name is an input', () => {
    const named = new Set<string>()
    for (const f of ['gate.sh', 'gate-push.sh']) {
      const text = readFileSync(join(here, f), 'utf8')
      for (const m of text.matchAll(
        /(?:^|[\s"'(=])((?:scripts|apps\/[a-z]+\/scripts)\/[A-Za-z0-9._/-]+\.(?:sh|ts|json|txt|mjs))/g,
      ))
        named.add(m[1] as string)
    }
    expect(named.size).toBeGreaterThan(5)
    expect(inputs([...named]).sort()).toEqual([...named].sort())
  })
})
