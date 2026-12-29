// The cli op `slack_bot_token {connection, token}` (#1812): the one op that is not a relay call. The token rides in the op's
// arguments only; it is never in a refusal, and only Main may ask (a thread session is refused by the generic rule).
import { describe, expect, test } from 'bun:test'
import { type CliOpDeps, runCliOp } from '../src/cli-ops.ts'
import { SENTENCES } from '../src/slack-bots.ts'

const CONN = 'cn_0123456789abcdefghijAB'
const TOKEN = 'xox' + 'b-1234567890-sentinelSECRETvalue0001'

function deps(over: Partial<CliOpDeps> = {}) {
  const calls: string[] = []
  const d = {
    terminal: true,
    keyInfo: () => ({ publicKeyB64: 'k', keyId: 'k1' }),
    slackBots: {
      setToken: async (c: string, t: string) => {
        calls.push(`set ${c} ${t === TOKEN ? 'TOKEN' : '?'}`)
        return 'Saved: replies go out as @b in T.'
      },
      removeToken: async (c: string) => {
        calls.push(`remove ${c}`)
        return SENTENCES.removed
      },
    },
    ...over,
  } as unknown as CliOpDeps
  return { d, calls }
}

describe('slack_bot_token', () => {
  test('a token with remove or a bad connection id is bad_args and nothing is called', async () => {
    const { d, calls } = deps()
    for (const args of [
      { connection: CONN, token: TOKEN, remove: true },
      { connection: '../x', token: TOKEN },
    ]) {
      const r = await runCliOp(d, 'c_1', 'slack_bot_token', args)
      expect(r).toMatchObject({ ok: false, code: 'bad_args' })
      expect(JSON.stringify(r)).not.toContain('sentinelSECRET')
    }
    expect(calls).toEqual([])
  })

  test('a thread session (a caller with a proof) is refused: Main only', async () => {
    const { d, calls } = deps({ caller: { thread: 'th_0123456789abcdef012345', frameProblem: () => undefined } })
    const r = await runCliOp(d, 'c_1', 'slack_bot_token', { connection: CONN, token: TOKEN })
    expect(r).toMatchObject({ ok: false, code: 'not_available' })
    expect(JSON.stringify(r)).not.toContain('sentinelSECRET')
    expect(calls).toEqual([])
  })

  test('a throw inside the service never carries the token out', async () => {
    const { d } = deps({
      slackBots: {
        setToken: async () => {
          throw new Error(`boom ${TOKEN}`)
        },
        removeToken: async () => 'x',
      },
    })
    const r = await runCliOp(d, 'c_1', 'slack_bot_token', { connection: CONN, token: TOKEN })
    expect(r.ok).toBe(false)
    expect(JSON.stringify(r)).not.toContain('sentinelSECRET')
  })
})
