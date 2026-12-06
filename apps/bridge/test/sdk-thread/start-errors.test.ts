import { expect, it } from 'bun:test'
import {
  ClaudeAppendSystemPromptFileError,
  ClaudeAppendSystemPromptMissingValueError,
  ClaudeCodeRootRefusalError,
  ClaudeCodeStartupExitError,
  ClaudeMcpRegistrationTimeoutError,
  ClaudeSettingsLaunchArgError,
  classifyClaudeStartError,
} from '../../src/sdk-thread/start-errors.ts'

const exit = {
  errorClass: 'process_exited_nonzero',
  telemetryMessage: 'Claude Code exited with code 1',
  message: 'private output',
}
const root = '--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons'

it('recognizes a root refusal before a generic process exit, only during startup', () => {
  const error = classifyClaudeStartError(exit, root, false)
  expect(error).toBeInstanceOf(ClaudeCodeRootRefusalError)
  expect(error?.retry).toBe(false)
  expect(error?.message).toContain('regular user')
  expect(classifyClaudeStartError(exit, root, true)).toBeUndefined()
})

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

it('keeps launch argument failures for the owner and registration timeouts for backoff', () => {
  for (const [error, word, retry] of [
    [new ClaudeAppendSystemPromptFileError('/prompt'), '/prompt', false],
    [new ClaudeAppendSystemPromptMissingValueError('--append-system-prompt'), 'text', false],
    [new ClaudeAppendSystemPromptMissingValueError('--append-system-prompt-file'), 'path', false],
    [new ClaudeSettingsLaunchArgError('/settings'), '/settings', false],
    [new ClaudeMcpRegistrationTimeoutError('initialize'), 'starting', true],
    [new ClaudeMcpRegistrationTimeoutError('setMcpServers'), 'tools', true],
  ] as const) {
    expect(classifyClaudeStartError(error, '', false)).toBe(error)
    expect(error.retry).toBe(retry)
    expect(error.message).toContain(word)
    expect(error.message).not.toContain('\n')
  }
})
