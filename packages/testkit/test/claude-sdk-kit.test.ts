import { describe, expect, it } from 'vitest'
import {
  askCanUseTool,
  expectAllow,
  expectDeny,
  FakeAbortError,
  type FakeSdkChild,
  scriptedSdkQuery,
  sdkAssistantError,
  sdkAssistantText,
  sdkDenial,
  sdkInit,
  sdkResult,
  sdkTextDelta,
  sdkToolResult,
  sdkToolUse,
  sdkToolUseStart,
  startCanUseTool,
} from '../src/index.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}

async function* oneUserMessage() {
  yield { type: 'user', message: { role: 'user', content: 'hello' } }
}

/** Starts a scripted child, feeds it one user message and collects everything it says until `until` says stop. */
async function run(
  script: Parameters<typeof scriptedSdkQuery>[0],
  options: Record<string, unknown> = {},
  o: Parameters<typeof scriptedSdkQuery>[1] = {},
) {
  const sdk = scriptedSdkQuery(script, o)
  const child = sdk.queryFn({ prompt: oneUserMessage(), options })
  await flush()
  return { sdk, child }
}

/** What the child has said so far (read off the child, so no iterator waiter is left pending). */
const types = (child: FakeSdkChild): string[] => child.said.map((m) => m.type)

/** Takes the n messages already queued off the iterator, so the next call shows what follows them. */
async function take(child: FakeSdkChild, n: number): Promise<void> {
  for (let i = 0; i < n; i++) await child.next()
}

describe('stream builders', () => {
  it('build the shapes the runner reads: tool calls, results, denials, streamed events', () => {
    expect(sdkInit('s1')).toEqual({ type: 'system', subtype: 'init', session_id: 's1' })
    const call = sdkToolUse('Bash', { command: 'ls' }, 'tu9')
    expect((call.message as { content: unknown[] }).content).toEqual([
      { type: 'tool_use', id: 'tu9', name: 'Bash', input: { command: 'ls' } },
    ])
    expect(sdkToolResult('tu9', 'denied', { isError: true }).message).toEqual({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'tu9', content: 'denied', is_error: true }],
    })
    expect(sdkAssistantError('rate_limit').error).toBe('rate_limit')
    expect(sdkAssistantText('hi').message).toMatchObject({ content: [{ type: 'text', text: 'hi' }] })
    expect(sdkTextDelta('he').event).toMatchObject({ type: 'content_block_delta', delta: { text: 'he' } })
    expect(sdkToolUseStart('Bash').event).toMatchObject({
      type: 'content_block_start',
      content_block: { type: 'tool_use' },
    })
    const r = sdkResult({
      denials: [sdkDenial('Bash', 'tu9', { command: 'ls' })],
      isError: true,
      subtype: 'error_during_execution',
    })
    expect(r).toMatchObject({
      type: 'result',
      is_error: true,
      subtype: 'error_during_execution',
      permission_denials: [{ tool_name: 'Bash', tool_use_id: 'tu9', tool_input: { command: 'ls' } }],
    })
  })
})

describe('scriptedSdkQuery', () => {
  it('plays the Nth turn when the Nth user message arrives, with the child’s own session id filled in', async () => {
    const { child } = await run([[sdkAssistantText('one'), sdkResult()], [sdkAssistantText('two')]])
    expect(types(child)).toEqual(['system', 'assistant', 'result'])
    expect(child.said.every((m) => m.session_id === child.sessionId)).toBe(true)
    expect(child.turnOpen).toBe(false) // the result step closed the turn
  })

  it('a turn with no result step stays open until the test ends it', async () => {
    const { child } = await run([[sdkAssistantText('thinking')]])
    expect(child.turnOpen).toBe(true)
    child.finishTurn()
    expect(child.turnOpen).toBe(false)
  })

  it('delivers streamed events only when the start set includePartialMessages', async () => {
    const script = [[sdkTextDelta('he'), sdkTextDelta('llo'), sdkAssistantText('hello')]]
    const off = await run(script, {})
    expect(types(off.child)).toEqual(['system', 'assistant'])
    const on = await run(script, { includePartialMessages: true })
    expect(types(on.child)).toEqual(['system', 'stream_event', 'stream_event', 'assistant'])
  })

  it('a hold waits until the test releases it, and a release before it is reached does not wait', async () => {
    const { child } = await run([[sdkAssistantText('before'), { hold: 'go' }, sdkAssistantText('after')]])
    expect(types(child)).toEqual(['system', 'assistant'])
    child.release('go')
    await flush()
    expect(types(child)).toEqual(['system', 'assistant', 'assistant'])
    const early = scriptedSdkQuery([[{ hold: 'x' }, sdkAssistantText('late')]])
    const c = early.queryFn({ prompt: oneUserMessage(), options: {} })
    c.release('x')
    await flush()
    expect(c.said.map((m) => m.type)).toEqual(['system', 'assistant'])
  })

  it('an exit step makes the iterator throw what the SDK throws when its child dies', async () => {
    const { child } = await run([[sdkAssistantText('a'), { exit: 137 }]])
    await take(child, 2)
    await expect(child.next()).rejects.toThrow('Claude Code process exited with code 137')
  })

  describe('abortController', () => {
    it('aborting ends the stream with AbortError, stops the script and releases a hold', async () => {
      const ac = new AbortController()
      const { child } = await run([[sdkAssistantText('start'), { hold: 'never' }, sdkAssistantText('never said')]], {
        abortController: ac,
      })
      expect(types(child)).toEqual(['system', 'assistant'])
      ac.abort()
      await flush()
      expect(child.aborted).toBe(true)
      await take(child, 2)
      await expect(child.next()).rejects.toBeInstanceOf(FakeAbortError)
      expect(child.said.map((m) => m.type)).toEqual(['system', 'assistant'])
    })

    it('a start whose controller is already aborted fails at once', async () => {
      const ac = new AbortController()
      ac.abort()
      const { child } = await run([[sdkAssistantText('x')]], { abortController: ac })
      expect(child.aborted).toBe(true)
      await expect(child.next()).rejects.toThrow('aborted')
    })

    it('a canUseTool request still open when the abort comes sees an aborted signal', async () => {
      const ac = new AbortController()
      let seen: AbortSignal | undefined
      let answer: (v: unknown) => void = () => {}
      const canUseTool = (_t: string, _i: unknown, o: { signal: AbortSignal }) => {
        seen = o.signal
        return new Promise((r) => {
          answer = r
        })
      }
      const { child } = await run([[{ ask: { tool: 'Bash', input: { command: 'ls' } } }]], {
        abortController: ac,
        canUseTool,
      })
      expect(seen?.aborted).toBe(false)
      ac.abort()
      answer({ behavior: 'deny', message: 'cancelled' })
      await flush()
      expect(seen?.aborted).toBe(true)
      expect(child.asks[0]?.abortedWhenAnswered).toBe(true)
    })
  })

  describe('canUseTool', () => {
    it('an ask step calls the start’s canUseTool with the tool, input, tool use id and a signal, and records the answer', async () => {
      const calls: unknown[][] = []
      const canUseTool = async (tool: string, input: unknown, o: unknown) => {
        calls.push([tool, input, o])
        return { behavior: 'allow', updatedInput: { command: 'ls -la' } }
      }
      const { child } = await run([[{ ask: { tool: 'Bash', input: { command: 'ls' }, toolUseID: 'tu7' } }]], {
        canUseTool,
      })
      expect(calls).toHaveLength(1)
      const [tool, input, o] = calls[0] as [
        string,
        unknown,
        { toolUseID: string; requestId: string; signal: AbortSignal },
      ]
      expect([tool, input, o.toolUseID, o.requestId, o.signal.aborted]).toEqual([
        'Bash',
        { command: 'ls' },
        'tu7',
        'tu7',
        false,
      ])
      expect(child.asks).toEqual([
        {
          tool: 'Bash',
          input: { command: 'ls' },
          toolUseID: 'tu7',
          abortedWhenAnswered: false,
          result: { behavior: 'allow', updatedInput: { command: 'ls -la' } },
        },
      ])
    })

    it('a start with no canUseTool, or one that throws, is recorded, not hidden', async () => {
      const none = await run([[{ ask: { tool: 'Bash' } }]], {})
      expect(none.child.asks[0]?.error).toContain('no canUseTool')
      const boom = await run([[{ ask: { tool: 'Bash' } }]], {
        canUseTool: async () => {
          throw new Error('policy exploded')
        },
      })
      expect(boom.child.asks[0]?.error).toBe('policy exploded')
    })
  })
})

describe('canUseTool drivers', () => {
  const policy = async (tool: string, input: Record<string, unknown>) => {
    if (tool === 'Read') return { behavior: 'allow' as const }
    if (tool === 'Bash') return { behavior: 'allow' as const, updatedInput: { ...input, command: 'echo safe' } }
    if (tool === 'Stop') return { behavior: 'deny' as const, message: 'owner said stop', interrupt: true }
    return { behavior: 'deny' as const, message: 'not allowed here' }
  }

  it('askCanUseTool hands over what the SDK does and returns the answer', async () => {
    let args: Record<string, unknown> = {}
    const answer = await askCanUseTool(
      async (_t, _i, o) => {
        args = o
        return { behavior: 'allow' }
      },
      'Edit',
      { file_path: '/home/alex/x' },
      { toolUseID: 'tu3', agentID: 'sub1', blockedPath: '/etc' },
    )
    expect(answer).toEqual({ behavior: 'allow' })
    expect(args).toMatchObject({ toolUseID: 'tu3', requestId: 'tu3', agentID: 'sub1', blockedPath: '/etc' })
    expect((args.signal as AbortSignal).aborted).toBe(false)
  })

  it('expectAllow and expectDeny pass on the right answer and fail, saying what came, on the wrong one', async () => {
    expectAllow(await askCanUseTool(policy, 'Read'))
    expectAllow(await askCanUseTool(policy, 'Bash', { command: 'rm -rf /' }), { command: 'echo safe' })
    expectDeny(await askCanUseTool(policy, 'Write'), { message: 'not allowed', interrupt: false })
    expectDeny(await askCanUseTool(policy, 'Stop'), { interrupt: true })
    expect(() => expectAllow({ behavior: 'deny', message: 'no' })).toThrow('expected allow; got {"behavior":"deny"')
    expect(() => expectAllow({ behavior: 'allow', updatedInput: { a: 1 } }, { a: 2 })).toThrow('expected updatedInput')
    expect(() => expectDeny({ behavior: 'allow' })).toThrow('expected deny')
    expect(() => expectDeny({ behavior: 'deny', message: 'x' }, { message: 'y' })).toThrow(
      'expected a message containing',
    )
    expect(() => expectDeny({ behavior: 'deny', message: 'x' }, { interrupt: true })).toThrow('expected interrupt true')
  })

  it('startCanUseTool leaves the request open: abort() fires the signal the callback was given', async () => {
    let seen: AbortSignal | undefined
    const req = startCanUseTool(async (_t, _i, o) => {
      seen = o.signal as AbortSignal
      await new Promise<void>((r) => seen?.addEventListener('abort', () => r(), { once: true }))
      return { behavior: 'deny', message: 'cancelled' }
    }, 'Bash')
    expect(seen?.aborted).toBe(false)
    req.abort()
    expectDeny(await req.answer, { message: 'cancelled' })
    expect(req.signal.aborted).toBe(true)
  })
})
