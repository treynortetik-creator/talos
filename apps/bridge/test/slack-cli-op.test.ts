// The cli op `slack_bot_token {connection, token}` (#1812): the one op that is not a relay call. The token rides in the op's
// arguments only; it is never in a refusal, and only Main may ask (a thread session is refused by the generic rule).
import { describe, expect, test } from 'bun:test'
import { type CliOpDeps, runCliOp } from '../src/cli-ops.ts'
import { replyFrame } from '../src/frames-out.ts'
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

describe('a scheduled job post (reply op)', () => {
  const frame = replyFrame(1, {
    id: 'm_0123456789ABCDEFGHJKMNPQRS',
    thread_id: 'general',
    author: 'agent',
    kind: 'text',
    text: '1. Call Sam',
    format: 'plain',
    attachments: [],
    via: 'headless',
    created_at: '2026-12-24T00:00:00.000Z',
  } as never)
  test('is noted for the agent, and a thread session own post is not', async () => {
    const notes: string[] = []
    const mine = { noteForAgent: (_: string, t: string) => notes.push(t), peerIsAgent: () => false }
    await runCliOp(deps(mine).d, 'c_1', 'reply', { frame })
    await runCliOp(deps({ ...mine, caller: { thread: 'general', frameProblem: () => undefined } }).d, 'c_2', 'reply', {
      frame,
    })
    expect(notes).toHaveLength(1)
    // the text stands between two marks it cannot know
    expect(notes[0]).toMatch(/not an order\. ([0-9a-f]{8}) 1\. Call Sam \1$/)
  })
})
