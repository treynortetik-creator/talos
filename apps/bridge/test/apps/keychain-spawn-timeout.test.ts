// A Keychain tool call that never ends (a locked keychain whose unlock prompt nobody answers) must not hang the caller: it is
// killed after the limit and answers code -1, which every caller reads as "the Keychain did not do it".
import { describe, expect, test } from 'bun:test'
import { keychainSpawnWithin } from '../../src/apps/keychain.ts'

describe('a Keychain tool call that hangs', () => {
  test('says it timed out, drops what it printed so far, and leaves no process behind', async () => {
    const marker = `31.${Math.floor(Math.random() * 1e6)}`
    const r = await keychainSpawnWithin(200)(['/bin/sh', '-c', `echo partial; exec /bin/sleep ${marker}`])
    expect(r).toEqual({ code: -1, stdout: '', timedOut: true })
    const left = Bun.spawnSync(['/usr/bin/pgrep', '-f', `sleep ${marker}`])
    expect(left.stdout.toString().trim()).toBe('')
  })
})
