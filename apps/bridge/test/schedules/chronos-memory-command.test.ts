import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ChronosBox, MON_0700_EDT } from './chronos-box.ts'

const boxes: ChronosBox[] = []
afterEach(() => {
  for (const b of boxes.splice(0)) b.dispose()
})

const RID = 'r_01ARZ3NDEKTSV4RRFFQ69G5FAV'
const EPOCH = '3f2b8c1e-aaaa-4bbb-8ccc-0123456789ab'
const TEXT =
  '--- memory (this job only) ---\nLast results, newest first:\n- 2026-10-04 ok: Posted.\nNotepad:\ncursor=41'
const sha = (s: string) => createHash('sha256').update(s).digest('hex')

function rig() {
  const box = new ChronosBox(MON_0700_EDT)
  boxes.push(box)
  const mem = join(box.dir, 'mem')
  mkdirSync(mem, { recursive: true, mode: 0o700 })
  box.mergeConfig({ memory_dir: mem })
  const cmd = 'echo ready'
  box.handWrite({ id: 'job-c', name: 'Job C', time: '07:30', prompt: '', extra: { kind: 'command', command: cmd } })
  /** What a pack for this job is bound to: the kind and the command only (`chronos api memory-binding`). */
  const binding = () => box.api<{ sha256: string }>(['memory-binding', 'job-c']).sha256
  const pack = (o: { bound?: string } = {}) =>
    writeFileSync(
      join(mem, 'job-c.pack.json'),
      JSON.stringify({
        v: 1,
        job: 'job-c',
        prompt_sha256: o.bound ?? binding(),
        epoch: EPOCH,
        notepad: true,
        text: TEXT,
        notepad_text: 'cursor=41',
        results_text: '2026-10-04 ok: Posted.',
      }),
    )
  const run = () => {
    const result = box.cli(['memory-command', 'job-c', RID])
    expect(result.status, result.err).toBe(0)
    return result.out.trim()
  }
  return { mem, pack, run }
}

test('a command gets private scratch files and its own notepad output path', () => {
  const r = rig()
  r.pack()
  const vars = r.run()
  const dir = join(r.mem, 'run', `job-c.${RID}`)
  expect(vars.split('\n').find((line) => line.startsWith('export TALOS_MEMORY_DIR='))).toContain(dir)
  expect(vars).toContain('TALOS_MEMORY_NOTEPAD_OUT=')
  expect(vars).toContain(join(dir, 'notepad.new'))
  expect(lstatSync(dir).mode & 0o777).toBe(0o700)
  expect(readFileSync(join(dir, 'notepad.txt'), 'utf8')).toBe('cursor=41')
  expect(readFileSync(`${dir}/results.txt`, 'utf8').trim()).toBe('2026-10-04 ok: Posted.')
  expect(readFileSync(`${dir}/memory.wrapped.txt`, 'utf8')).toContain(TEXT)
  for (const f of readdirSync(dir)) expect(lstatSync(`${dir}/${f}`).mode & 0o777).toBe(0o600)
})

test('a pack bound to other command text is skipped: no variables, no scratch folder, no receipt', () => {
  const r = rig()
  r.pack({ bound: sha('older command') })
  expect(r.run()).toBe('')
  expect(existsSync(join(r.mem, 'run'))).toBe(false)
  expect(existsSync(join(r.mem, 'receipts'))).toBe(false)
})
