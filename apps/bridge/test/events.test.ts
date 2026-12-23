// gate-reads: apps/bridge/src/*
// The bridge side of the events registry (docs/HOOKS-AND-COMMANDS.md B2): emitEvent refuses what is not registered, every call
// site names a registered event, and the fields a real call carries parse against the registered payload.
import { describe, expect, test } from 'bun:test'
import { eventInfo, THREAD_FOLDER_CHOSEN_EVENT, type ThreadT } from '@talos-app/protocol'
import { emitEvent, emitFolderEvents } from '../src/events.ts'

function recorder() {
  const info: Array<[string, Record<string, unknown> | undefined]> = []
  const warn: Array<[string, Record<string, unknown> | undefined]> = []
  return {
    info,
    warn,
    log: {
      info: (m: string, f?: Record<string, unknown>) => void info.push([m, f]),
      warn: (m: string, f?: Record<string, unknown>) => void warn.push([m, f]),
    },
  }
}

describe('emitEvent', () => {
  test('fields that do not parse (a path, a wrong type) write no event line and the warning never repeats their values', () => {
    const r = recorder()
    expect(
      emitEvent(r.log, 'thread.folder_chosen', { thread_id: 'trip', cleared: true, path: '/home/example/private' }),
    ).toBe(false)
    expect(emitEvent(r.log, 'thread.folder_chosen', { thread_id: 'trip', cleared: 'yes-secret-word' })).toBe(false)
    expect(r.info).toEqual([])
    expect(r.warn).toHaveLength(2)
    expect(JSON.stringify(r.warn)).not.toContain('/home/example/private')
    expect(JSON.stringify(r.warn)).not.toContain('secret-word')
  })
})

describe('emitFolderEvents', () => {
  const t = (id: string, cwd?: string) => ({ id, session_opts: cwd ? { cwd } : undefined }) as unknown as ThreadT

  test('what it really emits parses against the registered payload and carries no path', () => {
    const r = recorder()
    emitFolderEvents(r.log, [t('a', '/p/one'), t('b')], [t('a'), t('b', '/p/two')])
    expect(r.warn).toEqual([])
    expect(r.info).toHaveLength(2)
    const info = eventInfo(THREAD_FOLDER_CHOSEN_EVENT)
    for (const [, f] of r.info) {
      const { event, ...fields } = f as Record<string, unknown>
      expect(event).toBe(THREAD_FOLDER_CHOSEN_EVENT)
      expect(info?.payload.safeParse(fields).success).toBe(true)
    }
    expect(JSON.stringify(r.info)).not.toContain('/p/')
  })
})
