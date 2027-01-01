// #1812 sections 2 and 9: an agent's shell cannot set a Slack bot token; EVERY session gets that deny rule.
import { describe, expect, test } from 'bun:test'
import { denyRules } from '../src/guards/rules.ts'
import { terminalOnly, terminalOnlyNames } from '../src/talos.ts'

const rules = denyRules({ home: '/home/alex/talos', writeDenied: [] } as never)

describe('talos-app slack', () => {
  test('is terminal-only, and its Bash form is denied', () => {
    expect(terminalOnlyNames('talos-app')).toContain('slack')
    expect(terminalOnly(['slack', 'bot-token', 'cn_0123456789abcdefghijAB'])).toBe('slack')
    expect(rules).toContain('Bash(talos-app slack:*)')
  })
})

describe('a thread session', () => {
  test("may not run talos-app slack (it is not on the thread's allow list)", async () => {
    const { workerCliRefusal } = await import('../src/worker/cli-refusal.ts')
    const { mkdtempSync, realpathSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), 'slack-wc-'))
    expect(
      workerCliRefusal(['slack', 'bot-token', 'cn_0123456789abcdefghijAB'], { TALOS_SESSION_ROLE: 'worker' }, cwd),
    ).toBeDefined()
  })
})
