// The models and effort levels the installed Claude Code reports, against the lists two real versions gave (fixtures/claude-supported-models.json).
import { expect, test } from 'bun:test'
import { supportedModelsFrom } from '../../src/sdk-thread/supported-models.ts'
import recorded from '../fixtures/claude-supported-models.json'

const ALL = ['low', 'medium', 'high', 'xhigh', 'max']
const find = (list: ReturnType<typeof supportedModelsFrom>, value: string) => list.find((m) => m.value === value)

test('an older Claude and a newer one each give their own models, by name', () => {
  const older = supportedModelsFrom(recorded['2.1.299'])
  const newer = supportedModelsFrom(recorded['2.1.356'])
  expect(find(older, 'opus')).toEqual({
    value: 'opus',
    label: 'Opus 5.5',
    efforts: ALL,
    line: 'Best for everyday, complex tasks',
  })
  expect(find(newer, 'opus')).toEqual({
    value: 'opus',
    label: 'Opus 5.6',
    efforts: ALL,
    line: 'For complex work and everyday tasks',
  })
  expect(find(older, 'claude-opus-5-5')).toBeUndefined()
  expect(find(newer, 'claude-opus-5-5')?.label).toBe('Opus 5.5')
})
