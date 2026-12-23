// #2339: a failed turn of SDK Main tells the owner a way out that exists. SDK Main has no terminal on a Mac, so no line may send the owner
// there, and a conversation Claude cannot take (too big, or an image it cannot read) is left by typing /clear, which must work right then.
import { expect, it } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { BridgeContext } from '../../src/context.ts'
import { writeJsonAtomic } from '../../src/fsutil.ts'
import { askMainCommand } from '../../src/session/sdk-main-command.ts'
import { MainRuntime } from '../../src/supervisor/main-runtime.ts'
import { flush, ID, macOf, world } from './config-dir-world.ts'

const NEW_ID = '99999999-2222-3333-4444-555555555555'
const LOGIN = { HOME: '/Users/alex' }

async function macMain() {
  const w = world({ login: LOGIN })
  const saved: string[] = []
  w.deps.saveSessionId = (id) => {
    saved.push(id)
    w.cfg.session = { id, conversation_seen: true }
    w.save()
  }
  w.deps.macSdk = macOf(LOGIN)
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn, undefined, { paneGone: async () => true })
  await main.attachOrStart(true)
  await w.advance(main, 6)
  expect(main.status().phase).toBe('running')
  return { w, main, saved }
}
const failed = (over: Record<string, unknown>) => ({
  type: 'result',
  subtype: 'success',
  is_error: true,
  num_turns: 1,
  uuid: 'r1',
  ...over,
})

const NO_WAY_ON = ['prompt_too_long', 'blocking_limit', 'rapid_refill_breaker', 'image_error']

for (const reason of NO_WAY_ON)
  it(`${reason}: /clear typed right after the line starts a new conversation, and the next message goes to it`, async () => {
    const { w, main, saved } = await macMain()
    try {
      const child = w.sdk.last()
      child.say(failed({ terminal_reason: reason }))
      await flush()
      const text = (m: unknown) => JSON.stringify((m as { message: { content: unknown } }).message.content)
      const before = child.inputs.length
      // the live file is the host's own; without a real child's pid the test says it, with the run's epoch
      mkdirSync(join(w.home, 'run'), { recursive: true })
      writeJsonAtomic(join(w.home, 'run/main-sdk-live'), {
        session: ID,
        at: w.deps.wallMs(),
        epoch: main['sdk']['epoch'],
        busy: false,
      })
      const ctx = {
        paths: { home: w.home },
        clock: {
          now: () => w.deps.wallMs(),
          setTimeout: (fn: () => void) => void setImmediate(fn),
          clearTimeout() {},
        },
      } as unknown as BridgeContext
      const asked = askMainCommand(ctx, '/clear')
      await flush()
      await main.tick()
      await flush()
      expect(child.inputs.slice(before).map(text)).toEqual([expect.stringContaining('/clear')])
      // what the real CLI (0.3.299) says to it, seen in this state: an init with a new session id and a result that ran no turn
      child.init(NEW_ID)
      child.say({ type: 'result', subtype: 'success', is_error: false, num_turns: 0, result: '', uuid: 'r2' })
      await flush()
      await asked
      expect(saved).toEqual([NEW_ID])
      expect(main.status()).toMatchObject({ phase: 'running', sessionId: NEW_ID })
      expect(w.lines()).toHaveLength(1) // the failure's own line; /clear itself is no failure
      // Main is free again and the same child takes the next message
      expect(main['sdk'].turnIdle()).toBe(true)
      expect(main['sdk']['send']('hello')).toBe(true)
      await flush()
      expect(text(child.inputs.at(-1))).toContain('hello')
      expect(w.sdk.children).toHaveLength(1)
    } finally {
      await main.stop()
    }
  })
