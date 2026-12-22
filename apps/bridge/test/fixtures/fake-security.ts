// A stand-in for `/usr/bin/security` with its items in a folder, so two processes can share one fake login Keychain. It knows the
// commands macosKeychainStore sends and answers with the real exit codes: 44 for no such item, 45 for an add without -U of an
// item that exists. Each command is one atomic step, as in the Keychain.
//
// Run as a program it is the slow reader of secrets-home-scope.test.ts: `<items folder> <home> <account home>` reads one secret
// through homeScopedStore, says "writing" and waits for a line on stdin before its first write, then prints the value it got.
import { linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homeScopedStore } from '../../src/secrets/home-scope.ts'
import { macosKeychainStore, type SecretSpawn } from '../../src/secrets/store.ts'

export const FAKE_SERVICE = 'com.talos.app.peer'
export const FAKE_ACCOUNT = 'peer:work'

export type FakeCommand = 'find' | 'add' | 'update' | 'delete'
type Hooks = {
  before?: (cmd: FakeCommand) => Promise<void> | void
  after?: (cmd: FakeCommand) => Promise<void> | void
}

export function fakeSecurity(dir: string, hooks: Hooks = {}): SecretSpawn {
  const answer = (cmd: FakeCommand, words: string[]): { code: number; stdout: string } => {
    const arg = (flag: string) => words[words.indexOf(flag) + 1] as string
    const path = join(dir, encodeURIComponent(`${arg('-s')}|${arg('-a')}`))
    try {
      if (cmd === 'find') return { code: 0, stdout: `${readFileSync(path, 'utf8')}\n` }
      if (cmd === 'delete') {
        unlinkSync(path)
        return { code: 0, stdout: '' }
      }
      const tmp = `${path}.${process.pid}.tmp`
      writeFileSync(tmp, arg('-w'))
      if (cmd === 'update') renameSync(tmp, path)
      else
        try {
          linkSync(tmp, path)
        } finally {
          unlinkSync(tmp)
        }
      return { code: 0, stdout: '' }
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return { code: 44, stdout: '' }
      if (code === 'EEXIST') return { code: 45, stdout: '' }
      throw e
    }
  }
  return async (argv, stdin) => {
    const words = stdin === undefined ? argv.slice(1) : stdin.trim().split(' ')
    const cmd: FakeCommand =
      words[0] === 'find-generic-password'
        ? 'find'
        : words[0] === 'delete-generic-password'
          ? 'delete'
          : words.includes('-U')
            ? 'update'
            : 'add'
    await hooks.before?.(cmd)
    const r = answer(cmd, words)
    await hooks.after?.(cmd)
    return { ...r, stderr: '' }
  }
}

if (import.meta.main) {
  const [dir, home, account] = process.argv.slice(2) as [string, string, string]
  let waited = false
  const slow = fakeSecurity(dir, {
    before: async (cmd) => {
      if (waited || (cmd !== 'add' && cmd !== 'update')) return
      waited = true
      console.log('writing')
      await Bun.stdin.stream().getReader().read()
    },
  })
  const store = homeScopedStore(macosKeychainStore(slow), home, { kind: 'peer', account, copyLegacyFor: () => true })
  console.log(await store.get(FAKE_SERVICE, FAKE_ACCOUNT))
}
