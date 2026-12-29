import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Sidecar } from '../../src/schedules/sidecar.ts'

describe('Sidecar with the liveness gate closed', () => {
  test('markNotified leaves no key behind, so the owner is still told once the gate opens', () => {
    let open = false
    const sc = new Sidecar(mkdtempSync(join(tmpdir(), 'sidecar-gate-')), () => open)
    expect(sc.markNotified('fail|daily-digest', 5)).toBe(false)
    expect(sc.wasNotified('fail|daily-digest')).toBe(false)
    open = true
    expect(sc.markNotified('fail|daily-digest', 6)).toBe(true)
    expect(sc.wasNotified('fail|daily-digest')).toBe(true)
  })
})
