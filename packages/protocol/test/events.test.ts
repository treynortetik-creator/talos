// The one registry of named events (docs/HOOKS-AND-COMMANDS.md B2). Names, payload shapes and the moved constants.
import { describe, expect, test } from 'vitest'
import { EVENTS, eventInfo } from '../src/index.ts'

const CARD = 'c_01HZX0000000000000000000AA'

describe('the events registry', () => {
  test('each payload is ids and enums only: it parses a real shape and refuses an extra key such as a path', () => {
    const good: Record<string, Record<string, unknown>> = {
      'thread.folder_chosen': { thread_id: 'trip', cleared: false },
      'dialog.card_posted': { dialog_kind: 'dev_channels', thread_id: 'main', card_id: CARD },
      'dialog.card_answered': { dialog_kind: 'login', thread_id: 'main', card_id: CARD, choice: null },
      'thread.created': { thread_id: 'trip', source: 'agent_card' },
      'thread.renamed': { thread_id: 'trip', source: 'owner' },
      'thread.archived': { thread_id: 'trip', source: 'agent_trust' },
      'thread.unarchived': { thread_id: 'trip', source: 'agent_card' },
      'setting.changed': { setting: 'threads.topic', thread_id: 'trip', source: 'agent_card' },
      'bug.reported': {
        report_id: '01HZX0000000000000000000AA',
        device_id: 'd_abcdefghijklmnopqrst',
        webhook: 'off',
        bridge: 'queued',
      },
    }
    for (const e of EVENTS) {
      const fields = good[e.name]
      expect(fields, `a sample for ${e.name}`).toBeDefined()
      expect(e.payload.safeParse(fields).success, e.name).toBe(true)
      expect(e.payload.safeParse({ ...fields, path: '/home/example/secret' }).success, `${e.name} + path`).toBe(false)
    }
    expect(
      eventInfo('thread.folder_chosen')?.payload.safeParse({ thread_id: 'Not A Thread', cleared: true }).success,
    ).toBe(false)
  })

  test('setting.changed names a setting of the table and nothing else: no free text, no value', () => {
    const info = eventInfo('setting.changed')
    expect(info?.payload.safeParse({ setting: 'timezone', source: 'owner' }).success).toBe(true)
    expect(info?.payload.safeParse({ setting: 'my private note', source: 'owner' }).success).toBe(false)
    expect(info?.payload.safeParse({ setting: 'timezone', source: 'owner', value: 'Europe/Paris' }).success).toBe(false)
    expect(info?.payload.safeParse({ setting: 'timezone', source: 'someone' }).success).toBe(false)
    for (const name of ['thread.created', 'thread.renamed', 'thread.archived'])
      expect(
        eventInfo(name)?.payload.safeParse({ thread_id: 'trip', source: 'owner', name: 'Trip' }).success,
        name,
      ).toBe(false)
  })
})
