import { describe, expect, it } from 'bun:test'
import { WORKER_POINTER_TEXT } from '@talos-app/protocol'
import { REQUEST_SILENCE_MS } from '../../src/sdk-thread/request-watch.ts'
import { flush, SID, rig as start } from './rig.ts'

async function rig(o: Parameters<typeof start>[0] = {}) {
  const w = start(o)
  const { clock, sdk } = w
  await w.wake()
  /** Time passes with nothing said: `set` to the instant, then every timer due by then fires once. */
  const pass = async (ms: number) => {
    clock.set(clock.now() + ms)
    clock.advance(0)
    await flush()
  }
  const say = async (m: Record<string, unknown>) => {
    sdk.last().say({ session_id: SID(1), ...m } as never)
    await flush()
  }
  const requesting = () => say({ type: 'system', subtype: 'status', status: 'requesting', uuid: 'u1' })
  const retry = (attempt = 1, extra: Record<string, unknown> = {}) =>
    say({
      type: 'system',
      subtype: 'api_retry',
      attempt,
      max_retries: 10,
      retry_delay_ms: 500,
      error_status: 503,
      error: 'server_error',
      uuid: `r${attempt}`,
      ...extra,
    })
  return { sdk, w, pass, say, requesting, retry }
}
const FULL = REQUEST_SILENCE_MS

describe('a message that came during the hung turn is never erased (issue 1661)', () => {
  /** A message A went in as a steer, B came after it, and the CLI took A (naming its uuid): B is owed, the turn still hangs. */
  async function owedB(o: Parameters<typeof start>[0] = {}) {
    const x = await rig(o)
    await x.w.runner.notify('trip') // A: a steer into the turn
    await x.w.runner.notify('trip') // B: noted behind it
    await flush()
    const steerUuid = (x.sdk.last().inputs[1] as { uuid?: string }).uuid
    expect(typeof steerUuid).toBe('string')
    await x.say({
      type: 'assistant',
      user_message_uuids: [steerUuid],
      message: { role: 'assistant', model: 'm', content: [] },
    })
    await x.requesting() // its next request hangs
    return x
  }
  it('an owed message and a CLI that ignores the interrupt: one restart delivers it', async () => {
    const x = await owedB({ interruptNever: true })
    await x.pass(FULL)
    await x.pass(5_000)
    await x.pass(1)
    expect(x.sdk.children).toHaveLength(2)
    const pointers = (x.sdk.last().inputs as Array<{ message: { content: string } }>).map((m) => m.message.content)
    expect(pointers).toEqual([WORKER_POINTER_TEXT])
  })
})

describe('a subagent that ran out of retries while the root waits on a tool or an owner card (R2-1)', () => {
  const rootTool = (id: string) => ({
    type: 'assistant',
    parent_tool_use_id: null,
    message: {
      role: 'assistant',
      model: 'claude-sonnet',
      content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'sleep 1800' } }],
    },
  })
  const rootResult = (id: string) => ({
    type: 'user',
    parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] },
  })
  it('a 30-minute root Bash tool is not cut by a subagent’s retry that ran out; the result arrives and the turn goes on', async () => {
    const x = await rig()
    await x.say(rootTool('toolu_b'))
    await x.retry(1, { parent_tool_use_id: 'toolu_a' })
    await x.say({
      type: 'assistant',
      parent_tool_use_id: 'toolu_a',
      message: { role: 'assistant', model: '<synthetic>', content: [] },
    }) // the subagent gave up
    for (let i = 0; i < 6; i++) await x.pass(5 * 60_000)
    expect(x.sdk.last().interrupts).toBe(0)
    expect(x.w.runner.stateOf('trip')).toBe('running')
    await x.say(rootResult('toolu_b'))
    await x.pass(3 * FULL) // the dropped wait does not come back with the tool's close
    await x.say({ type: 'assistant', message: { role: 'assistant', model: 'claude-sonnet', content: [] } })
    x.sdk.last().finishTurn()
    await flush()
    expect(x.w.runner.stateOf('trip')).toBe('idle')
    expect(x.sdk.last().interrupts).toBe(0)
  })
  it('an open owner card is not withdrawn by it, even when no tool_use was seen', async () => {
    const x = await rig()
    await x.say({
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-sonnet',
        content: [],
      },
    })
    const question = {
      questions: [
        {
          question: 'Which colour?',
          header: 'Colour',
          multiSelect: false,
          options: [
            { label: 'Red', description: 'warm' },
            { label: 'Blue', description: 'cool' },
          ],
        },
      ],
    }
    const answer = x.sdk
      .last()
      .canUseTool?.('AskUserQuestion', question, { signal: new AbortController().signal, toolUseID: 'toolu_c' })
    await flush()
    const asks = x.w.runner.asksOf('trip')
    expect(asks?.pending().length).toBe(1)
    await x.retry(1, { parent_tool_use_id: 'toolu_a' })
    await x.pass(3 * FULL)
    expect(asks?.pending().length).toBe(1) // not withdrawn
    expect(x.w.runner.stateOf('trip')).toBe('running')
    expect(x.sdk.last().interrupts).toBe(0)
    asks?.withdrawAll()
    expect(await answer).toMatchObject({ behavior: 'deny' })
  })
})
