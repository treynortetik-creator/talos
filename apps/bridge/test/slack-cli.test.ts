// `talos-app slack bot-token <connection> [--remove]` (#1812): the token is read from the terminal with echo off, never from argv or
// the environment, and handed to the running bridge over hub.sock as the one op `slack_bot_token`.
import { describe, expect, test } from 'bun:test'
import { BridgeRefusedError } from '../src/cli-link.ts'
import type { BridgeEnv } from '../src/config.ts'
import { readHidden } from '../src/peer/read-hidden.ts'
import { cmdSlack, SLACK_PROMPT, type SlackCliDeps } from '../src/slack-cli.ts'
import { AnswerLostError, BridgeNotRunningError } from '../src/transport.ts'
import { tempHome } from './helpers.ts'

const CONN = 'cn_0123456789abcdefghijAB'
const TOKEN = 'xox' + 'b-1234567890-sentinelSECRETvalue0001'

function rig(o: { answer?: unknown; throws?: Error; typed?: string } = {}) {
  const out: string[] = []
  const err: string[] = []
  const asked: string[] = []
  const prompts: string[] = []
  const calls: Array<{ op: string; args: Record<string, unknown>; terminal: boolean | undefined }> = []
  const waits: Array<number | undefined> = []
  const io = {
    isTerminal: true,
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
    prompt: async (q: string) => {
      prompts.push(q)
      return TOKEN
    },
    readSecret: async (q: string) => {
      asked.push(q)
      return o.typed ?? `${TOKEN}\n`
    },
    sleep: async () => {},
    now: () => 0,
  }
  const deps: SlackCliDeps = {
    call: async (_sock, op, args, opts) => {
      calls.push({ op, args, terminal: opts?.terminal })
      waits.push(opts?.timeoutMs)
      if (o.throws) throw o.throws
      return o.answer ?? { say: 'Saved: replies go out as @talos_bot in Acme.', ok: true }
    },
  }
  const env = { home: tempHome() } as BridgeEnv
  return { io, deps, env, out, err, asked, prompts, calls, waits }
}

describe('slack bot-token', () => {
  test('reads the token with echo off and hands it to the bridge, then prints the one sentence', async () => {
    const r = rig()
    const code = await cmdSlack(r.env, ['bot-token', CONN], r.io, r.deps)
    expect(code).toBe(0)
    expect(r.asked.length).toBe(1)
    expect(r.prompts).toEqual([]) // never the echoing prompt
    expect(r.calls).toEqual([{ op: 'slack_bot_token', args: { connection: CONN, token: TOKEN }, terminal: true }])
    expect(r.out).toEqual(['Saved: replies go out as @talos_bot in Acme.'])
    expect(r.err).toEqual([])
  })

  test('waits 75 s for the bridge (relay, Slack, key store get and set at 15 s each, plus margin), not the default 45 s', async () => {
    const r = rig()
    await cmdSlack(r.env, ['bot-token', CONN], r.io, r.deps)
    expect(r.waits).toEqual([75_000])
  })

  test('a refusal sentence is printed and the exit code is 1', async () => {
    const r = rig({ answer: { say: 'DM the bot once, then run this again.', ok: false } })
    expect(await cmdSlack(r.env, ['bot-token', CONN], r.io, r.deps)).toBe(1)
    expect(r.out).toEqual(['DM the bot once, then run this again.'])
  })

  test('--remove asks for nothing and sends no token', async () => {
    const r = rig({ answer: { say: 'Removed. Replies from this connection need a new token.', ok: true } })
    expect(await cmdSlack(r.env, ['bot-token', CONN, '--remove'], r.io, r.deps)).toBe(0)
    expect(r.asked).toEqual([])
    expect(r.calls).toEqual([{ op: 'slack_bot_token', args: { connection: CONN, remove: true }, terminal: true }])
  })

  test('a token on the command line is refused, and not sent, not printed', async () => {
    const r = rig()
    const code = await cmdSlack(r.env, ['bot-token', CONN, TOKEN], r.io, r.deps)
    expect(code).toBe(2)
    expect(r.calls).toEqual([])
    expect(JSON.stringify([r.out, r.err])).not.toContain('sentinelSECRET')
  })

  test('a bad connection id, a missing one and an unknown word are usage errors with nothing asked', async () => {
    for (const args of [[], ['bot-token'], ['bot-token', '../x'], ['bogus', CONN], ['bot-token', CONN, '--nope']]) {
      const r = rig()
      expect(await cmdSlack(r.env, args, r.io, r.deps), args.join(' ')).toBe(2)
      expect(r.asked).toEqual([])
      expect(r.calls).toEqual([])
      expect(r.err.length + r.out.length).toBeGreaterThan(0)
    }
  })

  test('nothing typed: no call', async () => {
    const r = rig({ typed: '  \n' })
    expect(await cmdSlack(r.env, ['bot-token', CONN], r.io, r.deps)).toBe(1)
    expect(r.calls).toEqual([])
  })

  test('without a way to hide the typing the command refuses rather than echo', async () => {
    const r = rig()
    const io = { ...r.io, readSecret: undefined }
    expect(await cmdSlack(r.env, ['bot-token', CONN], io, r.deps)).toBe(1)
    expect(r.calls).toEqual([])
  })

  test('no running bridge, a refusal from it and a surprise are each one plain line, never the token', async () => {
    for (const throws of [
      new BridgeNotRunningError(),
      new BridgeRefusedError('not_available', 'This bridge cannot keep Slack bot tokens.'),
      new Error(`boom ${TOKEN}`),
    ]) {
      const r = rig({ throws })
      expect(await cmdSlack(r.env, ['bot-token', CONN], r.io, r.deps)).toBe(1)
      expect(r.err.length).toBe(1)
      expect(JSON.stringify([r.out, r.err])).not.toContain('sentinelSECRET')
    }
  })

  test('an answer that was lost does not say nothing changed: the bridge may have saved the token', async () => {
    const r = rig({ throws: new AnswerLostError() })
    expect(await cmdSlack(r.env, ['bot-token', CONN], r.io, r.deps)).toBe(1)
    expect(r.err).toEqual([
      'The bridge did not answer in time; it may still have saved the token. Check the status on the connection page.',
    ])
  })

  test('the prompt is one stable line, written before echo is turned off, and echo is off while the token is read', async () => {
    const events: string[] = []
    const r = rig()
    const io = {
      ...r.io,
      out: (l: string) => events.push(`out:${l}`),
      readSecret: async (q: string) => {
        events.push(`secret:${q}`)
        return TOKEN
      },
    }
    await cmdSlack(r.env, ['bot-token', CONN], io, r.deps)
    expect(events[0]).toBe("secret:Paste the bot token (it won't show):")
    expect(SLACK_PROMPT).toBe("Paste the bot token (it won't show):")
  })
})

describe('readHidden', () => {
  test('turns echo off BEFORE it writes the prompt, so a pty peer that waits for the prompt types into a silent terminal', async () => {
    const events: string[] = []
    let onData: ((c: Buffer) => void) | undefined
    const stdin = {
      isTTY: true,
      setRawMode: (on: boolean) => events.push(`raw:${on}`),
      resume: () => events.push('resume'),
      pause: () => events.push('pause'),
      on: (_e: string, f: (c: Buffer) => void) => {
        onData = f
      },
      off: () => {},
    }
    const stdout = { write: (s: string) => events.push(`write:${s}`) }
    const p = readHidden('Q:', { stdin: stdin as never, stdout: stdout as never })
    await new Promise((r) => setTimeout(r, 0))
    onData?.(Buffer.from('abc\r'))
    expect(await p).toBe('abc')
    expect(events.indexOf('raw:true')).toBeGreaterThanOrEqual(0)
    expect(events.indexOf('raw:true')).toBeLessThan(events.indexOf('write:Q:'))
    expect(events.indexOf('write:Q:')).toBeLessThan(events.indexOf('raw:false'))
  })
})
