import { describe, expect, test } from 'bun:test'
import { accountReport, type ProbeQuery, probeAccount } from '../src/readiness-account.ts'

describe('local Claude initialization', () => {
  test('distinguishes signed out, unknown and non-subscription authentication', () => {
    expect(accountReport(undefined)).toMatchObject({ signedIn: null, problemCode: 'no account report' })
    const free = accountReport({ apiProvider: 'firstParty', tokenSource: 'claude.ai', subscriptionType: 'Claude Free' })
    expect(free).toMatchObject({ signedIn: true, problemCode: 'not a paid plan' })
    expect(accountReport({ tokenSource: 'none', apiKeySource: 'none' }).signedIn).toBe(false)
    expect(accountReport({ tokenSource: 'none', apiKeySource: 'apiKeyHelper' })).toMatchObject({
      signedIn: true,
      planLabel: null,
    })
    expect(accountReport({ apiProvider: 'bedrock' })).toMatchObject({ signedIn: true, planLabel: null })
    expect(accountReport({ tokenSource: 'none', email: 'alex@example.com' }).signedIn).toBe(true)
  })

  test.each([true, false])(
    'closes the query and sends zero messages (initialization succeeds: %s)',
    async (success) => {
      let closed = false
      let first: Promise<IteratorResult<unknown>> | undefined
      const query: ProbeQuery = ({ options, prompt }) => {
        expect(options.pathToClaudeCodeExecutable).toBe('/installed/claude')
        expect(options.settings).toMatchObject({ disableAllHooks: true })
        expect(options.persistSession).toBe(false)
        // a key in the owner's shell is no stop: the agent never gets it
        expect(options.env).not.toHaveProperty('ANTHROPIC_API_KEY')
        first = prompt[Symbol.asyncIterator]().next()
        return {
          initializationResult: async () => {
            if (!success) throw new Error('unavailable')
            return { account: { tokenSource: 'none' } }
          },
          close: () => {
            closed = true
          },
        }
      }
      const report = await probeAccount('/installed/claude', { ANTHROPIC_API_KEY: 'made-up' }, query)
      expect(report.signedIn).toBe(success ? false : null)
      expect(closed).toBe(true)
      expect((await first)?.done).toBe(true)
    },
  )
})
