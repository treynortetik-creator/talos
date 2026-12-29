import { expect, test } from 'bun:test'
import { scopedProposeArgs } from '../../src/schedules/worker-scope.ts'

test('worker proposals stay in the session and thread that asked', () => {
  const propose = (args: Record<string, unknown>) => scopedProposeArgs({ op: 'create', ...args }, { thread: 'trip' })
  expect(propose({})).toMatchObject({
    ok: true,
    args: { thread_id: 'trip', result_thread_id: 'trip', runner: 'session' },
  })
  for (const args of [
    { runner: 'headless' },
    { permissions: 'restricted' },
    { allowed_tools: ['Bash'] },
    { thread_id: 'garden' },
    { result_thread_id: 'garden' },
  ])
    expect(propose(args).ok).toBe(false)
})
