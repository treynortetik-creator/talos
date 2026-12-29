// @vitest-environment jsdom
// A share from Android/desktop Chrome waits in IndexedDB `talos-share` (files included). Signing out wipes the owner's
// private stores; the waiting share must go with them.
import { afterEach, expect, it, vi } from 'vitest'

// A tiny in-memory IndexedDB behind the `idb` API, keyed by database name, so both stores are real code.
const dbs = vi.hoisted(() => new Map<string, Map<string, Map<string, unknown>>>())
vi.mock('idb', () => ({
  openDB: async (name: string, _v: number, opts?: { upgrade?: (d: unknown) => void }) => {
    let db = dbs.get(name)
    if (!db) {
      db = new Map()
      dbs.set(name, db)
      opts?.upgrade?.({
        objectStoreNames: { contains: (n: string) => db?.has(n) ?? false },
        createObjectStore: (n: string) => void db?.set(n, new Map()),
      })
    }
    const s = (n: string) => {
      const store = db?.get(n) ?? new Map<string, unknown>()
      db?.set(n, store)
      return store
    }
    return {
      put: async (n: string, v: { id?: string }, k?: string) => void s(n).set(k ?? (v.id as string), v),
      get: async (n: string, k: string) => s(n).get(k),
      getAll: async (n: string) => [...s(n).values()],
      delete: async (n: string, k: string) => void s(n).delete(k),
      clear: async (n: string) => void s(n).clear(),
      close: () => {},
    }
  },
}))
vi.stubGlobal('indexedDB', {
  deleteDatabase: (name: string) => {
    dbs.delete(name)
    return {}
  },
})

import { clearAfterSessionEnd } from '../../src/features/auth/session.ts'
import { idbPendingStore } from '../../src/features/share/shareTarget.ts'
import { createIdbStorage } from '../../src/lib/storage.ts'

afterEach(() => dbs.clear())

const share = {
  id: 'p1',
  at: Date.now(),
  text: 'contract draft',
  files: [{ name: 'contract.pdf', type: 'application/pdf', size: 3, blob: new Blob(['pdf']) }],
}

it('sign-out (and a revoke) also removes a share still waiting with its files', async () => {
  await idbPendingStore().put(share)
  const storage = createIdbStorage()
  await storage.put('drafts', 'general', 'hello')
  await clearAfterSessionEnd(storage, 'revoked')
  expect(await storage.get('drafts', 'general')).toBeUndefined() // the owner's stores are wiped...
  expect(await idbPendingStore().get('p1')).toBeUndefined() // ...and the shared file must not stay behind
})
