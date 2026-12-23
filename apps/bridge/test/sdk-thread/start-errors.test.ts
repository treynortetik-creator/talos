import { expect, it } from 'bun:test'
import { ClaudeCodeStartupExitError, classifyClaudeStartError } from '../../src/sdk-thread/start-errors.ts'

const exit = {
  errorClass: 'process_exited_nonzero',
  telemetryMessage: 'Claude Code exited with code 1',
  message: 'private output',
}

it('retries a startup exit using the SDK status without exposing raw output', () => {
  for (const errorClass of ['process_exited_nonzero', 'process_killed_by_signal']) {
    const error = classifyClaudeStartError({ ...exit, errorClass }, 'private output', false)
    expect(error).toBeInstanceOf(ClaudeCodeStartupExitError)
    expect(error?.retry).toBe(true)
    expect(error?.message).toContain(exit.telemetryMessage)
    expect(error?.message).not.toContain('private output')
  }
  expect(classifyClaudeStartError(new Error('unrelated'), '', false)).toBeUndefined()
})
