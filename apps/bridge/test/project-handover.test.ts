// A thread becomes a project with its handover note in the folder, or it stays exactly as it was (folders/handover.ts).
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadExampleConfig } from '@talos-app/testkit'
import { ConfigFile } from '../src/config-file.ts'

test('a note that can’t be written moves nothing, and one that can is a file, never a setting', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'handover-')))
  const at = (p: string) => join(home, p)
  mkdirSync(at('Documents/Taken'), { recursive: true })
  writeFileSync(at('Documents/Taken/HANDOVER.md'), 'old')
  const trip = { id: 'trip', name: 'Trip', kind: 'fixed', created_at: '2030-03-04T05:06:07.000Z' }
  const cfg = loadExampleConfig('default')
  writeFileSync(at('config.json'), JSON.stringify({ ...cfg, threads: [...cfg.threads, trip] }))
  const f = new ConfigFile(at('config.json'), {
    roots: { home, talosHome: at('.talos') },
    projectsSupported: () => true,
  })
  const move = (folder: string, handover: string) => {
    const session_opts = { cwd: at(folder), project: true }
    const threads = f.config.threads.map((t) => ({ id: t.id, ...(t.id === 'trip' ? { session_opts, handover } : {}) }))
    return f.applyPatch(f.config.rev, { threads }).ok
  }
  const before = readFileSync(at('config.json'), 'utf8')
  expect([move('Documents/Taken', 'new'), move('Documents/Trip', ' ')]).toEqual([false, false])
  expect(readFileSync(at('config.json'), 'utf8')).toBe(before)
  expect(readFileSync(at('Documents/Taken/HANDOVER.md'), 'utf8')).toBe('old')
  expect(existsSync(at('Documents/Trip'))).toBe(false)
  expect(move('Documents/Trip', 'Where things stand')).toBe(true)
  expect(readFileSync(at('Documents/Trip/HANDOVER.md'), 'utf8')).toBe('Where things stand\n')
  expect(readFileSync(at('config.json'), 'utf8')).not.toContain('Where things stand')
  rmSync(home, { recursive: true, force: true })
})
