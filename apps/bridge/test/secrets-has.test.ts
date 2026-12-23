// SecretStore.has(): is the item there, asked WITHOUT reading its value (`talos-app facts` uses nothing else). It never writes, moves
// or copies, and "could not tell" is undefined, never a guess.
import { describe, expect, test } from 'bun:test'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { SecretStore } from '@talos-app/protocol'
import { homeScopedStore } from '../src/secrets/home-scope.ts'
import { macosKeychainStore, type SecretSpawn } from '../src/secrets/store.ts'
import { tempHome } from './helpers.ts'

const spawnOf = (answer: { code: number; stdout?: string; stderr?: string } | Error) => {
  const calls: string[][] = []
  const spawn: SecretSpawn = async (argv) => {
    calls.push(argv)
    if (answer instanceof Error) throw answer
    return { code: answer.code, stdout: answer.stdout ?? '', stderr: answer.stderr ?? '' }
  }
  return { spawn, calls }
}

describe('macOS Keychain', () => {
  test('find-generic-password WITHOUT -w: 0 is yes, 44 is no, anything else is "could not tell"', async () => {
    for (const [code, want] of [
      [0, true],
      [44, false],
      [36, undefined],
      [1, undefined],
    ] as const) {
      const { spawn, calls } = spawnOf({ code, stdout: 'password: "SHOULD-NEVER-BE-ASKED"' })
      expect(await macosKeychainStore(spawn).has('com.talos.app.peer', 'peer:work'), String(code)).toBe(want)
      expect(calls).toHaveLength(1)
      expect(calls[0]).toEqual([
        '/usr/bin/security',
        'find-generic-password',
        '-s',
        'com.talos.app.peer',
        '-a',
        'peer:work',
      ])
      expect(calls[0]).not.toContain('-w')
    }
  })
  test('a name that could be parsed as more than a name is refused', async () => {
    await expect(macosKeychainStore(spawnOf({ code: 0 }).spawn).has('a b', 'x')).rejects.toThrow()
  })
})

describe('home-scoped store', () => {
  const raw = (items: Record<string, boolean | undefined>) => {
    const asked: string[] = []
    const store: SecretStore = {
      backend: 'secret_service',
      strength: 'os_keyring',
      get: async () => {
        throw new Error('has() must not read a value')
      },
      set: async () => {
        throw new Error('has() must not write')
      },
      delete: async () => {
        throw new Error('has() must not delete')
      },
      has: async (service) => {
        asked.push(service)
        const key = Object.keys(items).find((k) => service === k || service.startsWith(`${k}.`))
        return key === undefined ? false : items[key]
      },
    }
    return { store, asked }
  }
  const home = () => realpathSync(tempHome('talos-has-'))

  test("the home's own item first; found, nothing else is asked, nothing is read, moved or copied", async () => {
    const r = raw({ 'com.talos.app.peer': true })
    const s = homeScopedStore(r.store, home(), { kind: 'peer', account: null })
    expect(await s.has('com.talos.app.peer', 'peer:work')).toBe(true)
    expect(r.asked).toHaveLength(1)
    expect(r.asked[0]).toMatch(/^com\.talos\.app\.peer\.[0-9a-f]{16}$/)
  })
  test('then the legacy item, only when this home may take or copy it', async () => {
    // the legacy item exists (answered for the bare service name only)
    const legacyOnly = (): SecretStore => {
      const r = raw({})
      return { ...r.store, has: async (service) => service === 'com.talos.app.peer' }
    }
    const copyable = homeScopedStore(legacyOnly(), home(), { kind: 'peer', account: null, copyLegacyFor: () => true })
    expect(await copyable.has('com.talos.app.peer', 'peer:work')).toBe(true)
    const notOurs = homeScopedStore(legacyOnly(), home(), { kind: 'peer', account: null, copyLegacyFor: () => false })
    expect(await notOurs.has('com.talos.app.peer', 'peer:work')).toBe(false)
    const plain = homeScopedStore(legacyOnly(), home(), { kind: 'peer', account: null })
    expect(await plain.has('com.talos.app.peer', 'peer:work')).toBe(false)
  })
  test('"could not tell" about the home\'s own item is "could not tell"', async () => {
    const r = raw({ 'com.talos.app.peer': undefined })
    expect(
      await homeScopedStore(r.store, home(), { kind: 'peer', account: null }).has('com.talos.app.peer', 'peer:work'),
    ).toBeUndefined()
  })
  test('a home that is not there cannot be named: refused, as every other call is', async () => {
    const r = raw({})
    await expect(
      homeScopedStore(r.store, join(home(), 'gone'), { kind: 'peer', account: null }).has('s', 'a'),
    ).rejects.toThrow()
  })
})
