import { expect, test } from 'bun:test'
import { readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MAX_THREADS } from '@talos-app/protocol'
import { loadExampleConfig } from '@talos-app/testkit'
import { ConfigFile } from '../src/config-file.ts'
import { tempHome } from './helpers.ts'

test('an old window holds the total limit until it leaves, even across a refresh', () => {
  let old = true
  const path = join(tempHome(), 'config.json')
  writeFileSync(path, JSON.stringify(loadExampleConfig('default')))
  const file = new ConfigFile(path, { countsArchived: () => old })
  const base = file.load()
  const threads = [...base.threads]
  for (let i = threads.length; i <= MAX_THREADS; i++)
    threads.push({ ...threads[0]!, id: `old_${i}`, name: `Old ${i}`, kind: 'agent', archived: true })
  const text = JSON.stringify({ ...base, threads, rev: base.rev + 1 })
  writeFileSync(path, text)
  utimesSync(path, new Date(), new Date(Date.now() + 5000))
  file.refresh()
  expect(() => file.update((c) => c)).toThrow(`at most ${MAX_THREADS}`)
  expect(readFileSync(path, 'utf8')).toBe(text)
  old = false
  const next = { ...threads[0]!, id: 'new_chat', name: 'New chat', kind: 'agent' as const }
  expect(file.applyPatch(base.rev + 1, { threads: [...threads, next] }).ok).toBe(true)
  expect(file.config.threads).toHaveLength(MAX_THREADS + 2)
  const restored = threads.map((t) => ({ ...t, archived: false }))
  expect(() => file.update((c) => ({ ...c, threads: [...restored, next] }))).toThrow('active threads')
  writeFileSync(path, JSON.stringify({ ...file.config, threads: restored }))
  utimesSync(path, new Date(), new Date(Date.now() + 10000))
  expect(file.reloadIfChanged()).toBe(false)
  expect(file.config.threads).toHaveLength(MAX_THREADS + 2)
})
