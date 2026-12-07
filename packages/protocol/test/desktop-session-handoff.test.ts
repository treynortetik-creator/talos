// The session hand-off file the bridge leaves for the Mac app: the shared fixtures parse, and a bad one does not.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DesktopSessionHandoff } from '../src/index.ts'

const fx = (n: string) =>
  JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'desktop-session-handoff', `${n}.json`), 'utf8'))
const ID = 'ef058376-aaaa-4bbb-8ccc-dddddddddddd'

describe('DesktopSessionHandoff', () => {
  it('accepts the shared fixtures', () => {
    expect(DesktopSessionHandoff.safeParse(fx('valid')).success).toBe(true)
    expect(DesktopSessionHandoff.safeParse(fx('valid-seen')).success).toBe(true)
  })
  it('rejects a bad uuid, an upper-case one, another version, and more than 5 previous ids', () => {
    const ok = fx('valid')
    for (const bad of [
      { ...ok, id: 'not-a-uuid' },
      { ...ok, id: ID.toUpperCase() },
      { ...ok, previous_ids: ['x'] },
      { ...ok, conversation_seen: 'x' },
      { ...ok, v: 2 },
      { ...ok, previous_ids: Array(6).fill(ID) },
    ])
      expect(DesktopSessionHandoff.safeParse(bad).success).toBe(false)
  })
})
