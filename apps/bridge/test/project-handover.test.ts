// A thread becomes a project with its handover note in the folder, or it stays exactly as it was (folders/handover.ts).
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadExampleConfig } from '@talos-app/testkit'
import { ConfigFile } from '../src/config-file.ts'
import type { BridgeContext } from '../src/context.ts'
import { FilesService } from '../src/files/service.ts'
import { ComingAside, comingFiles } from '../src/folders/handover-files.ts'
import { tempHome } from './helpers.ts'

/** A home with one thread, "shed", that can become a project in a folder of Documents. */
function world() {
  // /tmp, not TMPDIR: a CI run's TMPDIR is under ~/.cache, and files inside a hidden folder are refused by design
  const home = realpathSync(tempHome('talos-bridge-test-', '/tmp'))
  const at = (p: string) => join(home, p)
  for (const d of ['agent/shed', 'Documents/Shed', 'other']) mkdirSync(at(d), { recursive: true })
  const shed = { id: 'shed', name: 'Shed', kind: 'fixed', created_at: '2030-03-04T05:06:07.000Z' }
  const cfg = loadExampleConfig('default')
  writeFileSync(at('config.json'), JSON.stringify({ ...cfg, threads: [...cfg.threads, shed] }))
  const config = new ConfigFile(at('config.json'), {
    roots: { home, talosHome: at('.talos'), agentDir: at('agent') },
    projectsSupported: () => true,
  })
  const patch = (folder: string, handover: string, more = {}) => {
    const own = { session_opts: { cwd: at(folder), project: true }, handover, ...more }
    return { threads: config.config.threads.map((t) => ({ id: t.id, ...(t.id === 'shed' ? own : {}) })) }
  }
  return { at, config, patch, got: (f: string) => readFileSync(at(f), 'utf8') }
}

test('a note that can’t be written moves nothing, and one that can is a file, never a setting', () => {
  const { at, config, patch, got } = world()
  writeFileSync(at('Documents/Shed/HANDOVER.md'), 'old')
  const move = (folder: string, note: string) => config.applyPatch(config.config.rev, patch(folder, note)).ok
  const before = got('config.json')
  expect([move('Documents/Shed', 'new'), move('Documents/Trip', ' ')]).toEqual([false, false])
  expect(got('config.json')).toBe(before)
  expect(got('Documents/Shed/HANDOVER.md')).toBe('old')
  expect(existsSync(at('Documents/Trip'))).toBe(false)
  expect(move('Documents/Trip', 'Where things stand')).toBe(true)
  expect(got('Documents/Trip/HANDOVER.md')).toBe('Where things stand\n')
  expect(got('config.json')).not.toContain('Where things stand')
})

test('a project’s first message counts from its own time up to ten minutes back, else from when it is passed on', () => {
  const sent = '2030-03-04T05:06:07.000Z'
  const since = (later: number) => {
    const { config, patch } = world()
    config.applyPatch(config.config.rev, patch('Documents/Trip', 'n'))
    config.noteFirstMessage('shed', sent, Date.parse(sent) + later)
    return config.thread('shed')?.session_opts?.project_since
  }
  const passedOn = ['2030-03-04T05:16:07.001Z', '2030-03-04T05:06:06.000Z']
  expect([600_000, 600_001, -1000].map(since)).toEqual([sent, ...passedOn])
})

test('ticked files are copied beside the note and never over another; one that can’t come moves nothing', async () => {
  const { at, config, patch, got } = world()
  for (const f of ['agent/shed/cuts.txt', 'agent/CLAUDE.md', 'other/secret.txt', 'Documents/Shed/cuts.txt', 'a'])
    writeFileSync(at(f), f)
  symlinkSync(at('other/secret.txt'), at('agent/link.txt'))
  const media = { uploadBytes: () => Promise.reject(new Error('not here')) }
  const files = new FilesService({ rootFor: () => at('agent'), refused: [], media })
  const store = { db: { query: () => ({ all: () => [] }) } } // no message of this thread has an attachment
  const ctx = { config, files, store } as unknown as BridgeContext
  const move = async (...handover_files: object[]) => {
    const p = patch('Documents/Shed', 'Where things stand', { handover_files })
    const found = await comingFiles(ctx, p)
    const along = 'files' in found ? await new ComingAside(at('aside')).copy(found.files) : found
    return 'files' in along && config.applyPatch(config.config.rev, p, Date.now(), along).ok
  }
  const cuts = { path: 'shed/cuts.txt' }
  const bad = [{ path: 'link.txt' }, { path: '../other/secret.txt' }, { path: 'gone.txt' }, { media_id: 'md_other' }]
  for (const b of bad) expect(await move(cuts, b)).toBe(false)
  // gone before it is put in its place: what was put there before it is taken away again
  const along = ['a', 'gone'].map((f) => ({ from: '', name: 'a.txt', was: f, copy: at(f) }))
  const gone = { files: new Map([['shed', along]]) }
  expect(config.applyPatch(config.config.rev, patch('Documents/Shed', 'n'), Date.now(), gone).ok).toBe(false)
  expect(readdirSync(at('Documents/Shed'))).toEqual(['cuts.txt'])
  expect(await move(cuts, { path: 'CLAUDE.md' })).toBe(true)
  expect(readdirSync(at('Documents/Shed')).sort()).toEqual(['CLAUDE (2).md', 'HANDOVER.md', 'cuts (2).txt', 'cuts.txt'])
  for (const f of ['agent/shed/cuts.txt', 'Documents/Shed/cuts.txt']) expect(got(f)).toBe(f)
  expect(got('Documents/Shed/cuts (2).txt')).toBe('agent/shed/cuts.txt')
  expect(got('Documents/Shed/HANDOVER.md')).toContain('`cuts (2).txt`')
  expect(got('config.json')).not.toContain('handover')
})
