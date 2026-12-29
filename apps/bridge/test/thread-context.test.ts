import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchModel, windowFor } from '../src/router/worker-context.ts'
import { tempHome } from './helpers.ts'

test('an inherited model uses the configured long window and an explicit model overrides it', () => {
  const dir = tempHome()
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ model: 'opus[1m]' }))
  const window = (model: string) => windowFor(launchModel(dir, dir, model), 158_000)
  expect(window('inherit')).toBe(1_000_000)
  expect(window('sonnet')).toBe(200_000)
})
