import { realpathSync } from 'node:fs'
import { sep } from 'node:path'
import { runTmp } from './run-tmp.ts'

/** Only a fixture inside this preloaded test run may answer the doctor's plugin listing. */
export function modClaudeFixture(): { modClaudePath?: string } {
  const bin = Bun.which('claude', { PATH: process.env.PATH ?? '' })
  if (!bin) return {}
  const path = realpathSync(bin)
  if (!path.startsWith(realpathSync(runTmp) + sep)) throw new Error('doctor tests require a fixture Claude executable')
  return { modClaudePath: path }
}

/** A ready installation for tests of the doctor's other checks. */
export const readyClaude = async () => ({
  claude: { found: true, version: '2.1.304', minVersion: '2.1.304', tooOld: false, install: null },
  account: {
    signedIn: true,
    planLabel: 'Claude Pro Subscription',
    tokenSource: 'claude.ai',
    apiProvider: 'firstParty' as const,
    apiKeySource: null,
    problem: null,
  },
  mainRuntime: 'sdk' as const,
  tmux: { found: false, optional: true },
})
