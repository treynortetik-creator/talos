// #1812 sections 2 and 9: an agent's shell can neither set a Slack bot token nor read the secret store. `talos-app slack` is terminal-only
// (so the deny rule and the terminal gate both name it), and the Keychain and Secret Service read commands are in the deny list EVERY
// session gets (Main, threads and workers), not only MCP-app agent folders.
import { describe, expect, test } from 'bun:test'
import { denyRules } from '../src/guards/rules.ts'
import { KEYCHAIN_DENY } from '../src/guards/secret-store.ts'
import { terminalOnly, terminalOnlyNames } from '../src/talos.ts'

const rules = denyRules({ home: '/home/alex/talos', writeDenied: [] } as never)

describe('talos-app slack', () => {
  test('is terminal-only, and its Bash form is denied', () => {
    expect(terminalOnlyNames('talos-app')).toContain('slack')
    expect(terminalOnly(['slack', 'bot-token', 'cn_0123456789abcdefghijAB'])).toBe('slack')
    expect(rules).toContain('Bash(talos-app slack:*)')
  })
})

describe('the deny list every session gets', () => {
  test('refuses the Keychain and Secret Service reads', () => {
    for (const r of [
      ...KEYCHAIN_DENY,
      'Bash(secret-tool lookup:*)',
      'Bash(secret-tool search:*)',
      'Bash(security find-generic-password:*)',
      'Bash(security dump-keychain:*)',
    ])
      expect(rules, r).toContain(r)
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
