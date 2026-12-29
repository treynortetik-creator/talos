import { expect, it } from 'bun:test'
import { flush, rig, SID } from './rig.ts'

it('a command waiting for approval stays in the foreground until the grace after its card closes', async () => {
  const r = rig()
  try {
    await r.wake()
    const child = r.sdk.last()
    child.say({
      type: 'assistant',
      session_id: SID(1),
      message: {
        role: 'assistant',
        id: 'msg_1',
        content: [{ type: 'tool_use', id: 'cmd', name: 'Bash', input: { command: 'make' } }],
      },
    } as never)
    await flush()
    const ac = new AbortController()
    const answer = child.canUseTool?.('Bash', { command: 'make' }, { signal: ac.signal, toolUseID: 'cmd' })
    await flush()
    expect(r.runner.asksOf('trip')?.pending()).toEqual(['cmd'])
    await r.runner.notify('trip')
    await r.sleep(10000)
    expect(child.moves).toEqual([])
    ac.abort()
    await answer
    await r.sleep(2999)
    expect(child.moves).toEqual([])
    await r.sleep(1001)
    expect(child.moves).toEqual(['cmd'])
  } finally {
    r.runner.detach()
  }
})
