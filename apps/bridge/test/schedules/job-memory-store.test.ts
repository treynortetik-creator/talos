// Job memory files (docs/SCHEDULES.md "Job memory"): one small file per job under $TALOS_APP_HOME/job-memory, mode 0600,
// written atomically, never through a link. What goes into the prompt is data: wrapped, and every hidden character shown.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { bindingOf, JobMemory } from '../../src/schedules/job-memory.ts'
import { tempHome } from '../helpers.ts'

const homes: string[] = []
const mk = (canWrite = () => true) => {
  const home = tempHome('talos-job-memory-')
  homes.push(home)
  const wiped: string[] = []
  return { home, wiped, mem: new JobMemory(home, canWrite, (id) => wiped.push(id)) }
}
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})
const H = bindingOf('Summarise yesterday.\n', 'e1')

describe('links are refused', () => {
  test('a link where the file goes: not read, not written through, the target is untouched', () => {
    const { home, mem } = mk()
    mkdirSync(join(home, 'job-memory'), { mode: 0o700 })
    const target = join(home, 'elsewhere.json')
    writeFileSync(target, JSON.stringify({ v: 1, binding: H, notepad: 'planted', truncated: false, results: [] }))
    symlinkSync(target, join(home, 'job-memory', 'a-job.json'))
    expect(mem.read('a-job', H)).toBeNull()
    expect(mem.save('a-job', H, { notepad: 'overwritten' }).ok).toBe(false)
    expect(JSON.parse(readFileSync(target, 'utf8')).notepad).toBe('planted')
    mem.wipe('a-job') // removes the link itself, never what it points at
    expect(existsSync(target)).toBe(true)
  })

  test('a link where the folder goes: nothing is read from it or written into it', () => {
    const { home, mem } = mk()
    const elsewhere = join(home, 'elsewhere')
    mkdirSync(elsewhere)
    writeFileSync(
      join(elsewhere, 'a-job.json'),
      JSON.stringify({ v: 1, binding: H, notepad: 'planted', truncated: false, results: [] }),
    )
    symlinkSync(elsewhere, join(home, 'job-memory'))
    expect(mem.read('a-job', H)).toBeNull()
    expect(mem.save('a-job', H, { notepad: 'written' }).ok).toBe(false)
    expect(readdirSync(elsewhere)).toEqual(['a-job.json'])
    expect(JSON.parse(readFileSync(join(elsewhere, 'a-job.json'), 'utf8')).notepad).toBe('planted')
  })

  test('a job id cannot climb out of the folder', () => {
    const { home, mem } = mk()
    expect(mem.save('../escape', H, { notepad: 'x' }).ok).toBe(false)
    expect(mem.save('a/b', H, { notepad: 'x' }).ok).toBe(false)
    expect(existsSync(join(home, 'escape.json'))).toBe(false)
  })
})
