import { expect, it } from 'vitest'
import { ReadinessReport } from '../src/readiness.ts'

it('only shares the measurements used by welcome, including optional installer progress', () => {
  const account = { signedIn: true, planLabel: 'Claude Pro Subscription', problem: null }
  const install = { phase: 'installing', reason: null }
  const claude = { found: true, tooOld: false, install }
  expect(
    ReadinessReport.parse({
      claude: { ...claude, version: '1.2.3', install: { ...install, at: 'now' } },
      account: { ...account, tokenSource: 'claude.ai', email: 'alex@example.com' },
      mainRuntime: 'sdk',
    }),
  ).toEqual({ claude, account })
  expect(ReadinessReport.parse({ claude: { found: false, tooOld: null }, account }).claude.install).toBeUndefined()
})
