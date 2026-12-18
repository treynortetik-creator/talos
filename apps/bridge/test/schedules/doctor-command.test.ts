// #2039: the doctor command in a fix text names the Chronos the bridge really talks to, not always this checkout's.
import { afterEach, describe, expect, test } from 'bun:test'
import { ChronosAdapter, issueFor } from '../../src/schedules/chronos-adapter.ts'
import { doctorCommand, noteChronos } from '../../src/schedules/doctor-command.ts'

afterEach(() => noteChronos(null))

describe('doctorCommand', () => {
  test('names the discovered Chronos', () => {
    noteChronos('/Users/alex/.local/share/chronos/bin/chronos')
    expect(doctorCommand('mac')).toBe('/Users/alex/.local/share/chronos/bin/chronos doctor')
  })
  test('carries a custom config, quoted', () => {
    noteChronos('/opt/chronos/bin/chronos', '/Users/alex/My Config/c.json')
    expect(doctorCommand('mac')).toBe('CHRONOS_CONFIG="/Users/alex/My Config/c.json" /opt/chronos/bin/chronos doctor')
  })
  test('a bare name found on PATH falls back to the default path', () => {
    noteChronos('chronos')
    expect(doctorCommand('linux')).toBe('~/.local/share/chronos/bin/chronos doctor')
  })
  test('the fix text of tick_missing and run_hung uses it', () => {
    noteChronos('/opt/chronos/bin/chronos')
    for (const code of ['tick_missing', 'run_hung'] as const) {
      const fix = issueFor(code, '2026-12-17T00:00:00Z', null).fix ?? ''
      expect(fix).toContain('/opt/chronos/bin/chronos doctor')
      expect(fix).not.toContain('{doctor}')
    }
  })
})

describe('which Chronos the fix texts name', () => {
  test('a probe adapter does not, only the one discovery keeps', () => {
    noteChronos(null)
    const probe = new ChronosAdapter({ bin: '/opt/probe/bin/chronos', timeoutMs: 1000 })
    expect(doctorCommand('linux')).not.toContain('/opt/probe')
    probe.noteForFixTexts()
    expect(doctorCommand('linux')).toBe('/opt/probe/bin/chronos doctor')
  })
})
