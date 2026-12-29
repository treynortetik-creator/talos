import { expect, test } from 'claude-code/testing'
import { ControlRunner } from '../hooks/lib/controls.ts'
import type { EngineLike } from '../hooks/lib/engine.ts'
import { EventQueue, SessionFlags } from '../hooks/lib/events.ts'
import type { Control, ControlResult } from '../hooks/lib/link.ts'

// Each control can be refused immediately or reported after the engine answers.
function execute(control: Control, run = async () => ({ text: 'ok' })) {
  const commands: string[] = []
  const compacted: string[] = []
  const aborted: string[] = []
  const engine = {
    clock: { now: async () => 1_000_000, after: () => {} },
    session: {
      id: async () => 'sess_test',
      model: async () => 'claude-opus-5-5',
      compact: async ({ instructions }: { instructions: string }) => {
        compacted.push(instructions)
        return {}
      },
    },
    turn: {
      abort: async ({ turnId }: { turnId: string }) => {
        if (turnId !== 'active') throw new Error('turn ended')
        aborted.push(turnId)
      },
    },
    command: {
      list: async () => [
        ...['model', 'effort', 'context', 'clear', 'permissions'].map((name) => ({ name, source: 'builtin' })),
        { name: 'context', source: 'user' },
        { name: 'clear', source: 'user' },
      ],
      run: async ({ command }: { command: string }) => {
        commands.push(command)
        return run()
      },
    },
    config: { list: async () => [{ key: 'effort', value: 'high' }] },
  } as unknown as EngineLike
  const events = new EventQueue(() => 0)
  const flags = new SessionFlags(events)
  flags.turnStart('active')
  let report!: (result: ControlResult) => void
  const late = new Promise<ControlResult>((resolve) => {
    report = resolve
  })
  const caps = new Set(['command', 'clear', 'effort', 'model', 'stop', 'compact'] as const)
  const runner = new ControlRunner(engine, flags, events, caps, report)
  const result = runner.handle([{ control_id: 'phone', ...control }]).then(([early]) => early ?? late)
  return { result, commands, aborted, compacted, flags, events, runner }
}

test('phone Stop targets the named turn and reports a stale request', async () => {
  const active = execute({ action: 'stop', turn_id: 'active' })
  expect(await active.result).toMatchObject({ ok: true })
  expect(active.aborted).toEqual(['active'])
  active.flags.turnComplete('active', true)
  expect(active.flags.stoppedAtMac).toBe(false)
  const stale = execute({ action: 'stop', turn_id: 'old' })
  expect(await stale.result).toMatchObject({ ok: false, code: 'turn_mismatch' })
  expect(stale.aborted).toEqual([])
})

test('compact waits for the turn to finish and preserves the instructions', async () => {
  const h = execute({ action: 'compact', args: 'keep the plan' })
  expect(await h.result).toMatchObject({ ok: true })
  await h.runner.onTick()
  expect(h.compacted).toEqual([])
  h.flags.turnComplete('active', false)
  await h.runner.onTick()
  await h.runner.onTick()
  expect(h.compacted).toEqual(['keep the plan'])
})

test('a phone command cannot run a shadowed name or an unapproved built-in', async () => {
  for (const control of [
    { action: 'clear' },
    { action: 'command', command: 'context', source: 'builtin' },
    { action: 'command', command: 'permissions', source: 'builtin' },
  ]) {
    const h = execute(control)
    expect(await h.result).toMatchObject({ ok: false, code: 'command_not_allowed' })
    expect(h.commands).toEqual([])
  }
})

const model = (to_model = 'sonnet', expires_at = '2999-01-01T00:00:00.000Z') => ({
  action: 'command',
  command: 'model',
  source: 'builtin',
  args: 'sonnet',
  model_ticket: { to_model, expires_at },
})

test('an expired or mismatched ticket cannot start a model switch', async () => {
  for (const control of [model('haiku'), model('sonnet', '1970-01-01T00:00:01.000Z')]) {
    const h = execute(control)
    expect(await h.result).toMatchObject({ ok: false, code: 'args_invalid' })
    expect(h.commands).toEqual([])
  }
})

test('a user policy veto wins even if the engine prints the refusal instead of throwing', async () => {
  const reason = 'Blocked by a PreModelSwitch hook: policy: stay on opus'
  for (const run of [
    async () => ({ text: reason }),
    async () => {
      throw new Error(reason)
    },
  ]) {
    const h = execute(model(), run)
    const result = await h.result
    expect(result).toMatchObject({ ok: false, code: 'model_switch_denied' })
    expect(result.text).toContain('stay on opus')
    expect(await h.runner.allowsSwitch({ to_model: 'claude-sonnet-5-5' })).toBe(false)
  }
})

test('the phone sees no effort change if the engine kept the previous level', async () => {
  const h = execute({ action: 'command', command: 'effort', source: 'builtin', args: 'max' })
  expect(await h.result).toMatchObject({ ok: false, code: 'command_not_allowed' })
  expect(h.events.drain().some((e) => e.type === 'effort_changed')).toBe(false)
})
