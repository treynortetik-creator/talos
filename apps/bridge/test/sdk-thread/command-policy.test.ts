// The ported dispatch rules for slash commands (src/sdk-thread/command-policy.ts), after T3 Code's CommandPolicy.test.ts @ a22a4f9b (MIT).
// T3's cases that need other providers' capability tables (Cursor, Grok) are left out; the rest keep their names and expectations.
import { describe, expect, it } from 'bun:test'
import {
  isNativeMaintenanceCommand,
  isProviderSignOutPrompt,
  isSlashCommand,
  resolveMessageDispatch,
  resolveMessageDispatchIntent,
  type ThreadProjection,
  type TurnCapabilities,
} from '../../src/sdk-thread/command-policy.ts'

const activeRunId = 'command-policy-active-run'
const activeAttemptId = 'command-policy-active-attempt'
const userMessageId = 'command-policy-user-message'
const base: TurnCapabilities = {
  supportsActiveSteering: true,
  supportsQueuedMessages: true,
  supportsInterrupt: true,
  supportsSteeringByInterruptRestart: true,
}

function dispatchProjection(turns?: TurnCapabilities): ThreadProjection {
  return {
    runs:
      turns === undefined
        ? []
        : [
            {
              id: activeRunId,
              status: 'running',
              providerThreadId: 'pt',
              activeAttemptId,
              userMessageId,
            },
          ],
    messages: [{ id: userMessageId, text: 'first', attachments: [] }],
    providerThreads: turns === undefined ? [] : [{ id: 'pt', providerSessionId: 'ps' }],
    providerSessions: turns === undefined ? [] : [{ id: 'ps', capabilities: { turns } }],
    providerTurns: turns === undefined ? [] : [{ runAttemptId: activeAttemptId, status: 'running' }],
  }
}
const start = { type: 'start_immediately' } as const
const steer = { type: 'steer_active', targetRunId: activeRunId } as const
const queue = { type: 'queue_after_active' } as const
const restart = { type: 'restart_active', targetRunId: activeRunId } as const

describe('resolveMessageDispatchIntent', () => {
  it('resolves automatic message delivery from authoritative provider capabilities', () => {
    expect(resolveMessageDispatchIntent(dispatchProjection(), start, 'auto')).toEqual(start)
    expect(resolveMessageDispatchIntent(dispatchProjection(base), start, 'auto')).toEqual(steer)
    const queued = { ...base, supportsActiveSteering: false, supportsQueuedMessages: true }
    expect(resolveMessageDispatchIntent(dispatchProjection(queued), start, 'auto')).toEqual(queue)
    const restartOnly = { ...base, supportsActiveSteering: false, supportsQueuedMessages: false }
    expect(resolveMessageDispatchIntent(dispatchProjection(restartOnly), start, 'auto')).toEqual(restart)
  })

  for (const status of ['preparing', 'starting'] as const)
    it(`queues an automatic message while the handoff run is ${status}`, () => {
      const p = dispatchProjection(base)
      const moved = { ...p, runs: p.runs.map((run) => ({ ...run, status })) }
      expect(resolveMessageDispatchIntent(moved, start, 'auto')).toEqual(queue)
    })

  const gaps: Array<[string, ThreadProjection['providerTurns']]> = [
    ['has not started', []],
    ['is pending', [{ runAttemptId: activeAttemptId, status: 'pending' }]],
    ['has completed', [{ runAttemptId: activeAttemptId, status: 'completed' }]],
    ['belongs to a previous attempt', [{ runAttemptId: 'previous-attempt', status: 'running' }]],
  ]
  for (const [name, providerTurns] of gaps)
    it(`queues only automatic delivery when the active run's provider turn ${name}`, () => {
      const p = { ...dispatchProjection(base), providerTurns }
      expect(resolveMessageDispatchIntent(p, start, 'auto')).toEqual(queue)
      expect(resolveMessageDispatchIntent(p, start, 'steer')).toEqual(steer)
      expect(resolveMessageDispatchIntent(p, start, 'restart')).toEqual(restart)
    })

  // regression (T3 #26695): an interrupt-restart steer cancels background agents
  it('queues a steer for a provider that cannot steer either way', () => {
    const p = dispatchProjection({
      ...base,
      supportsActiveSteering: false,
      supportsSteeringByInterruptRestart: false,
      supportsQueuedMessages: true,
    })
    for (const intent of ['auto', 'steer'] as const)
      expect(resolveMessageDispatchIntent(p, start, intent)).toEqual(queue)
    expect(resolveMessageDispatchIntent(p, steer)).toEqual(queue)
    expect(resolveMessageDispatchIntent(p, start, 'restart')).toEqual(restart)
    const missing = { type: 'steer_active', targetRunId: 'command-policy-missing-run' } as const
    expect(resolveMessageDispatchIntent(p, missing)).toEqual(missing)
  })

  for (const text of ['/compact', ' /LOGOUT '])
    it(`queues a steer sent while ${JSON.stringify(text)} runs`, () => {
      const maintenance = { ...dispatchProjection(base), messages: [{ id: userMessageId, text, attachments: [] }] }
      for (const intent of ['auto', 'steer'] as const)
        expect(resolveMessageDispatchIntent(maintenance, start, intent)).toEqual(queue)
      expect(resolveMessageDispatchIntent(maintenance, steer)).toEqual(queue)
      expect(resolveMessageDispatchIntent(maintenance, start, 'restart')).toEqual(restart)
    })
})

// regression (T3 #32606): a slash command steered into a running turn replaced the task
describe('resolveMessageDispatch', () => {
  const cases: Array<[string, unknown]> = [
    ['/compact', queue],
    ['/context', queue],
    [' /context all\n', queue],
    ['/plugin:review-pr 12', queue],
    ['/home/alex/x.ts fails', steer],
    ['/ context', steer],
    ['$skill /context', steer],
  ]
  for (const [text, expected] of cases)
    it(`steers ${JSON.stringify(text)} only when it is not a slash command`, () => {
      for (const deliveryIntent of ['auto', 'steer'] as const)
        expect(
          resolveMessageDispatch(dispatchProjection(base), {
            dispatchMode: start,
            deliveryIntent,
            text,
            attachments: [],
          }),
        ).toEqual(expected as never)
    })
})

describe('the message tests', () => {
  it('isSlashCommand: a command, not a path, and never with an attachment', () => {
    expect(isSlashCommand({ text: '/context all', attachments: [] })).toBe(true)
    expect(isSlashCommand({ text: '/src/a.ts', attachments: [] })).toBe(false)
    expect(isSlashCommand({ text: '/compact', attachments: [{}] })).toBe(false)
  })
  it('isNativeMaintenanceCommand and isProviderSignOutPrompt read the whole message only', () => {
    expect(isNativeMaintenanceCommand({ text: ' /Compact ', attachments: [] })).toBe(true)
    expect(isNativeMaintenanceCommand({ text: '/compact now', attachments: [] })).toBe(false)
    expect(isNativeMaintenanceCommand({ text: '/compact', attachments: [{}] })).toBe(false)
    expect(isProviderSignOutPrompt({ text: '/logout', attachments: [] })).toBe(true)
    expect(isProviderSignOutPrompt({ text: '/logout', attachments: [{}] })).toBe(false)
  })
})
