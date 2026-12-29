import { describe, expect, it } from 'vitest'
import { getIntegration } from '../../src/index.ts'
import { conn, fixture, raw } from '../wp3/helpers.ts'

const gcal = getIntegration('gcal')

describe('gcal module', () => {
  it('normalizes the fixture (invite, changed, starting, cancelled; a bad key is skipped)', async () => {
    const events = await gcal.normalize(raw(fixture('gcal/fixtures/batch.json')), conn({ integration: 'gcal' }))
    expect(events.map((e) => e.kind)).toEqual(['gcal.invite', 'gcal.changed', 'gcal.starting', 'gcal.cancelled'])
  })
})
