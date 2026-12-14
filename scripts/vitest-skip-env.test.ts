// TALOS_VITEST_SKIP (vitest.config.ts): globs the scripts project leaves out. Vitest 5 ignores a command-line --exclude for
// projects, so the file list is read from a real `vitest list --filesOnly` (scripts/vitest-list.ts).
import { describe, expect, it } from 'vitest'
import { listedScripts } from './vitest-list'

describe('TALOS_VITEST_SKIP', () => {
  const LONG = ['[scripts] scripts/kit-tests.test.ts', '[scripts] scripts/root-install-v1-gate.test.ts']
  it('lists every scripts test with it unset, and leaves out exactly the named globs with it set', () => {
    const all = listedScripts(undefined)
    expect(all.status, all.stderr).toBe(0)
    for (const f of LONG) expect(all.files).toContain(f)
    const cut = listedScripts('**/kit-tests.test.ts,**/root-install-v1-gate.test.ts')
    expect(cut.status, cut.stderr).toBe(0)
    for (const f of LONG) expect(cut.files).not.toContain(f)
    expect(cut.files).toContain('[scripts] scripts/root-install.test.ts')
    expect(cut.files).toHaveLength(all.files.length - 2)
  })
})
