import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONFIG_PROPOSE_FEATURE } from '@talos-app/protocol'
import { loadExampleConfig } from '@talos-app/testkit'
import { ConfigFile } from '../src/config-file.ts'
import { type Harness, startHarness, tempHome } from './helpers.ts'

// One thread, one name: a patch (the app's, the agent's) or a tool write may not give a thread the name another thread has.
// A config.json that already holds duplicates still loads, and a change that leaves the pair alone passes.
let h: Harness
afterEach(async () => h?.stop())

const at = '2030-03-04T05:06:07.000Z'
const thread = (id: string, name: string, order: number, archived = false) => ({
  id,
  name,
  kind: 'fixed' as const,
  order,
  notify: 'all' as const,
  archived,
  created_at: at,
})
const taken = (n: string) => `Another thread is already called "${n}". Pick a different name.`

function fileWith(threads: unknown[]): ConfigFile {
  const home = tempHome()
  mkdirSync(home, { recursive: true })
  const base = loadExampleConfig('default')
  writeFileSync(join(home, 'config.json'), JSON.stringify({ ...base, threads: [...base.threads, ...threads] }))
  return new ConfigFile(join(home, 'config.json'))
}

/** A thread list patch replaces the array, so it names every thread; `edits` are the fields changed per id. */
const edit = (
  c: { threads: Array<{ id: string }> },
  edits: Record<string, Record<string, unknown>>,
  extra: unknown[] = [],
) => ({
  threads: [...c.threads.map((t) => ({ ...t, ...edits[t.id] })), ...extra],
})

describe('ConfigFile.applyPatch and thread names', () => {
  test('a rename onto the default thread is refused with the plain sentence and nothing is written', () => {
    const file = fileWith([thread('work', 'Work', 5)])
    const r = file.applyPatch(0, edit(file.config, { work: { name: 'General' } }))
    expect(r).toEqual({ ok: false, code: 'bad_frame', message: taken('General') })
    expect(file.config.rev).toBe(0)
    expect(file.config.threads.find((t) => t.id === 'work')?.name).toBe('Work')
  })

  test.each([
    ['other case', 'gENERAL'],
    ['spaces around it', '  General  '],
    ['full-width letters', 'Ｇｅｎｅｒａｌ'],
  ])('a rename that differs only by %s is refused too', (_why, name) => {
    const file = fileWith([thread('work', 'Work', 5)])
    const r = file.applyPatch(0, edit(file.config, { work: { name } }))
    expect(r.ok).toBe(false)
    expect(!r.ok && r.message).toContain('Another thread is already called')
  })

  test('an ARCHIVED thread keeps its name', () => {
    const file = fileWith([thread('old', 'Old Ideas', 5, true), thread('work', 'Work', 6)])
    const r = file.applyPatch(0, edit(file.config, { work: { name: 'old ideas' } }))
    expect(!r.ok && r.message).toBe(taken('old ideas'))
  })

  test('a new thread with a taken name is refused; a free name is made', () => {
    const file = fileWith([])
    const row = thread('news', 'general', 5)
    const bad = file.applyPatch(0, edit(file.config, {}, [row]))
    expect(!bad.ok && bad.message).toBe(taken('general'))
    const ok = file.applyPatch(0, edit(file.config, {}, [{ ...row, name: 'News' }]))
    expect(ok.ok).toBe(true)
  })

  test('renaming a thread to its own name in another case is allowed', () => {
    const file = fileWith([thread('work', 'Work', 5)])
    const r = file.applyPatch(0, edit(file.config, { work: { name: 'WORK' } }))
    expect(r.ok).toBe(true)
    expect(file.config.threads.find((t) => t.id === 'work')?.name).toBe('WORK')
  })

  test('ConfigFile.update (agent tools, approved cards) refuses a collision too', () => {
    const file = fileWith([thread('work', 'Work', 5)])
    expect(() =>
      file.update((c) => ({ ...c, threads: c.threads.map((t) => (t.id === 'work' ? { ...t, name: 'General' } : t)) })),
    ).toThrow(taken('General'))
    expect(file.config.rev).toBe(0)
  })
})

describe('a config.json that already holds duplicate names', () => {
  const dups = () => fileWith([thread('work', 'Work', 5), thread('work2', 'work', 6)])

  test('still loads, and reloadConfig does not refuse it', () => {
    const file = dups()
    expect(file.config.threads.filter((t) => t.name.toLowerCase() === 'work')).toHaveLength(2)
    expect(file.reloadIfChanged()).toBe(false)
  })

  test('a patch that changes another field of a duplicate, or archives it, passes', () => {
    const file = dups()
    expect(file.applyPatch(0, edit(file.config, { work2: { topic: 'second' } })).ok).toBe(true)
    expect(file.applyPatch(1, edit(file.config, { work: { archived: true } })).ok).toBe(true)
  })

  test('renaming one of the pair away passes; renaming a third thread onto the pair does not', () => {
    const file = fileWith([thread('work', 'Work', 5), thread('work2', 'work', 6), thread('misc', 'Misc', 7)])
    const bad = file.applyPatch(0, edit(file.config, { misc: { name: 'WORK' } }))
    expect(!bad.ok && bad.message).toBe(taken('WORK'))
    expect(file.applyPatch(0, edit(file.config, { work2: { name: 'Work two' } })).ok).toBe(true)
  })
})

test('a config.patch frame from the app with a taken name is answered with the sentence and the file is unchanged', async () => {
  h = await startHarness()
  const cfg = JSON.parse(readFileSync(join(h.home, 'config.json'), 'utf8'))
  const threads = [...cfg.threads, thread('work', 'Work', 5)]
  await h.app.sendConfigPatch(0, { threads })
  await h.relay.expectFrame('config.sync', (f) => f.rev === 1, { direction: 'from_bridge' })
  const f = await h.app.sendConfigPatch(1, edit({ threads }, { work: { name: ' GENERAL ' } }))
  const err = await h.relay.expectFrame('error', (e) => e.ref === f.id, { direction: 'from_bridge' })
  expect(err.code).toBe('bad_frame')
  expect(err.message).toBe(taken('GENERAL'))
  expect(JSON.parse(readFileSync(join(h.home, 'config.json'), 'utf8')).rev).toBe(1)
})

describe('config_propose (the agent) and thread names', () => {
  const start = () =>
    startHarness({
      relay: { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] },
      config: (c) => ({ ...c, settings_lock: true, threads: [...c.threads, thread('trip', 'Trip', 5)] }),
    })
  const propose = (x: Harness, changes: unknown[]) =>
    x.bridge.callTool('config_propose', { thread_id: 'general', reason: 'you asked', changes })
  const said = (r: { content: Array<{ text?: string }> }) => r.content.map((c) => c.text ?? '').join('')

  test('a rename onto another thread, or a new thread with its name, makes no card and says the sentence', async () => {
    h = await start()
    for (const changes of [
      [{ path: 'threads.trip.name', value: 'GENERAL' }],
      [{ path: 'threads.errands', value: { name: 'TRIP' } }],
    ]) {
      const r = await propose(h, changes)
      expect(r.isError).toBe(true)
      expect(said(r)).toContain('Another thread is already called')
    }
    expect(h.relay.frames.filter((f) => f.direction === 'from_bridge' && f.raw.type === 'card.create')).toHaveLength(0)
    expect(h.bridge.ctx.config.config.rev).toBe(0)
  })
})

// #1816 (an archived thread can be deleted by leaving it out of a patch) and #1867 (one thread, one name) read the same patch:
// each must still do its job when the other is in play.
describe('thread names and deleting an archived thread, together', () => {
  test('a rename onto an archived thread’s name is refused, and the archived thread is kept', () => {
    const file = fileWith([thread('work', 'Work', 5), thread('old', 'Old', 6, true)])
    const r = file.applyPatch(0, edit(file.config, { work: { name: 'Old' } }))
    expect(r).toEqual({ ok: false, code: 'bad_frame', message: taken('Old') })
    expect(file.config.rev).toBe(0)
    expect(file.config.threads.map((t) => t.id)).toContain('old')
  })

  test('a patch that deletes an archived thread and also renames a live one onto another name is refused whole', () => {
    const file = fileWith([thread('work', 'Work', 5), thread('play', 'Play', 6), thread('old', 'Old', 7, true)])
    const next = edit(file.config, { work: { name: 'Play' } })
    const r = file.applyPatch(0, { threads: (next.threads as Array<{ id: string }>).filter((t) => t.id !== 'old') })
    expect(r.ok).toBe(false)
    expect(file.config.rev).toBe(0)
    expect(file.config.threads.map((t) => t.id)).toEqual(expect.arrayContaining(['work', 'play', 'old']))
  })

  test('a settings save that leaves out a live thread is refused: only an archived thread may be left out', () => {
    const file = fileWith([thread('work', 'Work', 5), thread('play', 'Play', 6)])
    const next = edit(file.config, { work: { name: 'Work 2' } })
    const r = file.applyPatch(0, { threads: (next.threads as Array<{ id: string }>).filter((t) => t.id !== 'play') })
    expect(r.ok).toBe(false)
    expect(file.config.rev).toBe(0)
    expect(file.config.threads.find((t) => t.id === 'play')?.name).toBe('Play')
  })

  test('a rename in a save that sends every live thread still goes through next to an archived thread', () => {
    const file = fileWith([thread('work', 'Work', 5), thread('old', 'Old', 6, true)])
    const r = file.applyPatch(0, edit(file.config, { work: { name: 'Work 2' } }))
    expect(r.ok).toBe(true)
    expect(file.config.threads.find((t) => t.id === 'work')?.name).toBe('Work 2')
    expect(file.config.threads.find((t) => t.id === 'old')?.archived).toBe(true)
  })
})
