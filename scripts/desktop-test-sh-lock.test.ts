// apps/desktop/scripts/test.sh holds the desktop mutex by itself: run plainly it re-executes under `heavy-lock.sh desktop`, so a
// builder's `--filter X` can not run beside CI; inside a holder or a CI job it goes on. A stub heavy-lock.sh stands in for the real
// one and a copy of test.sh sits beside it, so no Swift runs.
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function tree(held: boolean) {
  const t = mkdtempSync(join(tmpdir(), 'tsh-'))
  dirs.push(t)
  mkdirSync(join(t, 'apps/desktop/scripts'), { recursive: true })
  mkdirSync(join(t, 'scripts'), { recursive: true })
  copyFileSync(join(here, '../apps/desktop/scripts/test.sh'), join(t, 'apps/desktop/scripts/test.sh'))
  // `held desktop` answers as set; `desktop <name> -- cmd` records the call and stops there
  writeFileSync(
    join(t, 'scripts/heavy-lock.sh'),
    `#!/bin/sh\nif [ "$1" = held ]; then exit ${held ? 0 : 1}; fi\necho "$@" > "${t}/call"\nexit 0\n`,
  )
  mkdirSync(join(t, 'bin'))
  writeFileSync(join(t, 'bin/swift'), '#!/bin/sh\nexit 0\n', { mode: 0o755 }) // the swift step itself: nothing runs
  return t
}
const runTest = (t: string, env: Record<string, string> = {}) =>
  spawnSync('bash', [join(t, 'apps/desktop/scripts/test.sh'), '--filter', 'X'], {
    env: { PATH: `${t}/bin:/usr/bin:/bin`, HOME: t, TALOS_LIVE_FENCE_ACTIVE: '1', ...env },
    encoding: 'utf8',
  })

describe('apps/desktop/scripts/test.sh and the desktop mutex', () => {
  it('outside a holder it re-executes itself under heavy-lock.sh desktop', () => {
    const t = tree(false)
    expect(runTest(t).status).toBe(0)
    expect(readFileSync(join(t, 'call'), 'utf8')).toMatch(/^desktop desktop test\.sh -- bash .*test\.sh --filter X\n$/)
  })

  it.each([
    ['inside a desktop holder', true, {}],
    ['inside a CI job', false, { TALOS_CI_SLOT_RUN: '1' }],
  ])('%s it does not re-execute', (_n, held, env) => {
    const t = tree(held)
    expect(runTest(t, env).status).toBe(0) // goes on to the stub swift step
    expect(() => readFileSync(join(t, 'call'), 'utf8')).toThrow()
  })
})
