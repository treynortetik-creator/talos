import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chronosCandidates } from '../../src/schedules/discovery.ts'
import { testTempDir } from '../temp-dirs.ts'

test('finds the recorded kit install and only offers the checkout after configuration', () => {
  const userHome = testTempDir('chronos-')
  const config = join(userHome, 'config.json')
  const dir = join(userHome, 'elsewhere')
  mkdirSync(join(userHome, 'talos'))
  writeFileSync(join(userHome, 'talos', 'chronos-dir'), `${dir}\n`)
  const candidates = () => chronosCandidates({ pathDirs: [], userHome, chronosConfig: config }, 'checkout', userHome)
  expect(candidates()).toContain(join(dir, 'bin', 'chronos'))
  expect(candidates()).not.toContain('checkout')
  writeFileSync(config, '{}')
  expect(candidates()).toContain('checkout')
})
