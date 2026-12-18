// The cli op `slack_bot_token {connection, token}` (#1812): the one op that is not a relay call. The token rides in the op's
// arguments only; it is never in a refusal, and only Main may ask (a thread session is refused by the generic rule).
import { describe, expect, test } from 'bun:test'
import { CLI_OPS, type CliOpDeps, runCliOp } from '../src/cli-ops.ts'
import { SENTENCES } from '../src/slack-bots.ts'

const CONN = 'cn_0123456789abcdefghijAB'
const TOKEN = 'xox' + 'b-1234567890-sentinelSECRETvalue0001'

function deps(over: Partial<CliOpDeps> = {}) {
  const calls: string[] = []
  const d = {
    http: {},
    devices: { list: () => [] },
    keyInfo: () => ({ publicKeyB64: 'k', keyId: 'k1' }),
    terminal: true,
    settingsLocked: () => false,
    now: () => 1,
    threadProblem: () => undefined,
    uploadFile: async () => ({}),
    sendDurable: async () => ({ state: 'acked' }),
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
  test('is in the op table', () => {
    expect(CLI_OPS.slack_bot_token).toBeDefined()
  })

  test('a token is handed to the bridge and the fixed sentence comes back as data', async () => {
    const { d, calls } = deps()
    const r = await runCliOp(d, 'c_1', 'slack_bot_token', { connection: CONN, token: TOKEN })
    expect(r).toEqual({
      t: 'cli_result',
      id: 'c_1',
      ok: true,
      data: { say: 'Saved: replies go out as @b in T.', ok: true },
    })
    expect(calls).toEqual([`set ${CONN} TOKEN`])
  })

  test('remove: true deletes, with no token', async () => {
    const { d, calls } = deps()
    const r = await runCliOp(d, 'c_1', 'slack_bot_token', { connection: CONN, remove: true })
    expect(r).toMatchObject({ ok: true, data: { say: SENTENCES.removed, ok: true } })
    expect(calls).toEqual([`remove ${CONN}`])
  })

  test('a token with remove, neither, an extra key or a bad connection id is bad_args and nothing is called', async () => {
    const { d, calls } = deps()
    for (const args of [
      { connection: CONN, token: TOKEN, remove: true },
      { connection: CONN },
      { connection: CONN, token: TOKEN, extra: 1 },
      { connection: '../x', token: TOKEN },
      { connection: CONN, token: '' },
      { connection: CONN, token: TOKEN.repeat(50) },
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

  test('a bridge with no Slack service answers a plain refusal', async () => {
    const { d } = deps({ slackBots: undefined })
    const r = await runCliOp(d, 'c_1', 'slack_bot_token', { connection: CONN, token: TOKEN })
    expect(r).toMatchObject({ ok: false, code: 'not_available' })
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

describe('the op answer says whether it was done', () => {
  test('a refusal sentence is ok:false (the command exits 1), a saved or removed one is ok:true', async () => {
    const say = (s: string) => deps({ slackBots: { setToken: async () => s, removeToken: async () => s } }).d
    const run = (s: string) => runCliOp(say(s), 'c_1', 'slack_bot_token', { connection: CONN, token: TOKEN })
    expect(await run('DM the bot once, then run this again.')).toMatchObject({ data: { ok: false } })
    expect(await run('Update your relay first.')).toMatchObject({ data: { ok: false } })
    expect(await run('Saved: replies go out as @a in b.')).toMatchObject({ data: { ok: true } })
  })
})
