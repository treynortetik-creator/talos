// @vitest-environment node
// IndexedDB can fail two ways: the open is refused, or a connection that opened fine dies later and every transaction on
// it fails. Neither may be remembered: the next call opens again, so "Try again" and the send queue recover on their own.
import { describe, expect, it, vi } from 'vitest'

let plan: Array<'ok' | 'refuse' | 'dead'> = []
vi.mock('idb', () => ({
  openDB: async () => {
    const mode = plan.shift()
    if (mode === 'refuse')
      throw new DOMException('A mutation operation was attempted on a database that did not allow it.')
    const m = new Map<string, unknown>()
    const dead = () => {
      if (mode === 'dead') throw new DOMException('The database connection is closing.', 'InvalidStateError')
    }
    return {
      get: async (_s: string, k: string) => {
        dead()
        return m.get(k)
      },
      put: async (_s: string, v: unknown, k: string) => {
        dead()
        m.set(k, v)
      },
      close: () => {},
    }
  },
}))

import { createIdbStorage } from '../src/lib/storage.ts'

describe('createIdbStorage', () => {
  it('a problems database that will not open does not touch the keys or the outbox', async () => {
    plan = ['ok', 'refuse', 'ok'] // main opens, then the problems database is refused
    const st = createIdbStorage()
    await st.put('keys', 'device', { ok: 1 })
    await expect(st.put('problems', 'p1', { q: 1 })).rejects.toThrow()
    expect(await st.get('keys', 'device')).toEqual({ ok: 1 })
    await st.put('outbox', 'a', { id: 'a' })
    expect(await st.get('outbox', 'a')).toEqual({ id: 'a' })
  })

  it('a connection that opened fine and later fails at transaction time is replaced, and the call succeeds', async () => {
    plan = ['dead', 'ok']
    const st = createIdbStorage()
    await st.put('outbox', 'a', { id: 'a' }) // the first connection fails here, on a live handle
    expect(await st.get('outbox', 'a')).toEqual({ id: 'a' })
  })

  it('while every connection is dead the call fails, and the dead handle is not kept for later', async () => {
    plan = ['dead', 'dead', 'ok']
    const st = createIdbStorage()
    await expect(st.get('keys', 'device')).rejects.toThrow('closing')
    await st.put('keys', 'device', { ok: 1 }) // a later call opens a new connection instead of reusing a dead one
    expect(await st.get('keys', 'device')).toEqual({ ok: 1 })
  })
})
