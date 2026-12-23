// A config.json with more than MAX_THREADS threads is not taken while the bridge runs (the last good config stays in memory). The
// next save must not put that older copy over the file: the threads the owner has there would be gone.
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_THREADS } from '@talos-app/protocol'
import { loadExampleConfig } from '@talos-app/testkit'
import { ConfigFile } from '../src/config-file.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** A running bridge's config file, then an edit by the owner that leaves `total` threads in it. */
function edited(total: number) {
  const dir = mkdtempSync(join(tmpdir(), 'overcap-'))
  dirs.push(dir)
  const path = join(dir, 'config.json')
  writeFileSync(path, JSON.stringify(loadExampleConfig('default')))
  const config = new ConfigFile(path)
  config.load()
  const raw = JSON.parse(readFileSync(path, 'utf8'))
  for (let i = raw.threads.length; i < total; i++)
    raw.threads.push({
      id: `mine_${i}`,
      name: `Mine ${i}`,
      kind: 'agent',
      order: i,
      notify: 'all',
      archived: true,
      created_at: '2026-10-28T00:00:00.000Z',
    })
  const text = JSON.stringify({ ...raw, rev: raw.rev + 1 })
  writeFileSync(path, text)
  return { config, path, text }
}

test('a save from the phone leaves a file with too many threads as it is, and says so', () => {
  const x = edited(MAX_THREADS + 1)
  x.config.reloadIfChanged()
  const r = x.config.applyPatch(x.config.config.rev, { agent: { name: 'Atlas' } })
  expect(readFileSync(x.path, 'utf8')).toBe(x.text)
  expect(r).toMatchObject({ ok: false, message: expect.stringContaining(`at most ${MAX_THREADS}`) })
})

test('so does a write by a tool, also when a read-only refresh saw the file first', () => {
  const x = edited(MAX_THREADS + 1)
  x.config.refresh()
  expect(() => x.config.update((c) => ({ ...c, agent: { name: 'Atlas' } }))).toThrow(`at most ${MAX_THREADS}`)
  expect(readFileSync(x.path, 'utf8')).toBe(x.text)
})

test('once the file is back within the limit it is taken, and saves work again', () => {
  const x = edited(MAX_THREADS + 1)
  x.config.reloadIfChanged()
  const raw = JSON.parse(x.text)
  writeFileSync(x.path, JSON.stringify({ ...raw, threads: raw.threads.slice(0, MAX_THREADS), rev: raw.rev + 10 }))
  x.config.reloadIfChanged()
  expect(x.config.applyPatch(x.config.config.rev, { agent: { name: 'Atlas' } })).toMatchObject({ ok: true })
  expect(JSON.parse(readFileSync(x.path, 'utf8')).threads).toHaveLength(MAX_THREADS)
})

test('a config that was already over the limit when it was loaded can still be saved', () => {
  const x = edited(MAX_THREADS + 1)
  const fresh = new ConfigFile(x.path)
  fresh.load()
  expect(fresh.applyPatch(fresh.config.rev, { agent: { name: 'Atlas' } })).toMatchObject({ ok: true })
  expect(JSON.parse(readFileSync(x.path, 'utf8')).threads).toHaveLength(MAX_THREADS + 1)
})

test('one already over the limit does not save over an edit that adds a thread', () => {
  const x = edited(MAX_THREADS + 1)
  const running = new ConfigFile(x.path)
  running.load()
  const raw = JSON.parse(x.text)
  const more = JSON.stringify({
    ...raw,
    threads: [...raw.threads, { ...raw.threads.at(-1), id: 'extra', name: 'Extra' }],
  })
  writeFileSync(x.path, more)
  expect(running.applyPatch(running.config.rev, { agent: { name: 'Atlas' } })).toMatchObject({ ok: false })
  expect(readFileSync(x.path, 'utf8')).toBe(more)
})
