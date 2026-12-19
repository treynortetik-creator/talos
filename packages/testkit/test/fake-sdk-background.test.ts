// The fake query's `backgroundTasks()`: what the real call answers (a foreground command or subagent of the root that has no result
// yet can be moved; anything else answers false), and the ways a test can make it refuse, throw, hang or be missing.
import { describe, expect, it } from 'vitest'
import { type FakeSdkChild, type FakeSdkOptions, fakeSdkQuery } from '../src/index.ts'

async function* none() {
  yield { type: 'user', message: { role: 'user', content: 'hi' } }
}
const start = (o: FakeSdkOptions = {}, options: Record<string, unknown> = {}): FakeSdkChild =>
  fakeSdkQuery(o).queryFn({ prompt: none(), options })

const call = (c: FakeSdkChild, id: string, name = 'Bash', input: Record<string, unknown> = {}, parent?: string) =>
  c.say({
    type: 'assistant',
    parent_tool_use_id: parent ?? null,
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
  })
const results = (c: FakeSdkChild) =>
  c.said
    .filter((m) => m.type === 'user')
    .map((m) => (m.message as { content: Array<{ tool_use_id: string }> }).content[0]?.tool_use_id)

describe('backgroundTasks', () => {
  it('moves an open root foreground tool of a movable name by its id, says a placeholder result, and answers true', async () => {
    const c = start()
    for (const [id, name] of [
      ['a', 'Bash'],
      ['b', 'PowerShell'],
      ['c', 'Agent'],
      ['d', 'Task'],
    ] as const)
      call(c, id, name)
    for (const id of ['a', 'b', 'c', 'd']) expect(await c.backgroundTasks?.(id)).toBe(true)
    expect(results(c)).toEqual(['a', 'b', 'c', 'd'])
    expect(await c.backgroundTasks?.('a')).toBe(false) // already moved: closed
  })

  it('answers false for an unknown id, a closed tool, a background tool, a subagent’s tool and a tool that cannot move', async () => {
    const c = start()
    call(c, 'bg', 'Bash', { run_in_background: true })
    call(c, 'sub', 'Bash', {}, 'toolu_agent')
    call(c, 'rd', 'Read')
    call(c, 'done')
    c.say({
      type: 'user',
      parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'done', content: 'x' }] },
    })
    for (const id of ['nope', 'bg', 'sub', 'rd', 'done']) expect(await c.backgroundTasks?.(id)).toBe(false)
    expect(results(c)).toEqual(['done']) // the one the test closed itself; nothing was moved
  })

  it('a turn’s result closes what was open', async () => {
    const c = start()
    call(c, 'a')
    c.finishTurn()
    expect(await c.backgroundTasks?.('a')).toBe(false)
  })

  it('with no id it moves every open tool, and answers true only when there was one', async () => {
    const c = start()
    expect(await c.backgroundTasks?.()).toBe(false)
    call(c, 'a')
    call(c, 'b', 'Agent')
    expect(await c.backgroundTasks?.()).toBe(true)
    expect(results(c)).toEqual(['a', 'b'])
    expect(c.moves).toEqual([undefined, undefined])
  })

  it('records every call, by id', async () => {
    const c = start()
    await c.backgroundTasks?.('x')
    await c.backgroundTasks?.('y')
    expect(c.moves).toEqual(['x', 'y'])
  })

  it('refuse: n answers false to the first n calls, whatever the tool, then answers as usual', async () => {
    const c = start({ backgroundTasks: { refuse: 2 } })
    call(c, 'a')
    expect(await c.backgroundTasks?.('a')).toBe(false)
    expect(await c.backgroundTasks?.('a')).toBe(false)
    expect(await c.backgroundTasks?.('a')).toBe(true)
  })

  it('throw rejects, hang never answers, none leaves the method off', async () => {
    await expect(start({ backgroundTasks: 'throw' }).backgroundTasks?.('a')).rejects.toThrow()
    const h = start({ backgroundTasks: 'hang' })
    let settled = false
    void h.backgroundTasks?.('a').then(() => (settled = true))
    for (let i = 0; i < 40; i++) await Promise.resolve()
    expect(settled).toBe(false)
    expect(h.moves).toEqual(['a'])
    expect(start({ backgroundTasks: 'none' }).backgroundTasks).toBeUndefined()
  })

  it('a start with CLAUDE_CODE_DISABLE_BACKGROUND_TASKS in its env throws, as the real call does', async () => {
    const c = start({}, { env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' } })
    call(c, 'a')
    await expect(c.backgroundTasks?.('a')).rejects.toThrow()
    expect(await start({}, { env: {} }).backgroundTasks?.('a')).toBe(false)
  })

  it('says the list of moved commands that still run, and a notification and a shorter list when one ends', async () => {
    const c = start()
    call(c, 'a')
    call(c, 'b')
    await c.backgroundTasks?.('a')
    await c.backgroundTasks?.('b')
    const lists = () =>
      c.said
        .filter((m) => m.subtype === 'background_tasks_changed')
        .map((m) => (m.tasks as Array<{ task_id: string }>).map((t) => t.task_id))
    expect(lists()).toEqual([['a'], ['a', 'b']])
    c.endBackground('a')
    expect(lists().at(-1)).toEqual(['b'])
    expect(c.said.some((m) => m.subtype === 'task_notification' && m.task_id === 'a')).toBe(true)
    c.endBackground('a') // already ended: nothing more is said
    expect(lists()).toHaveLength(3)
  })
})
