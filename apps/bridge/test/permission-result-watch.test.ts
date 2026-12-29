import { afterEach, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ResultWatch, safeTranscriptPath } from '../src/permission/transcript-watch.ts'

const SID = '9a7c1e52-0b3d-4f6a-8c21-5d4e3f2a1b00'
const ID = 'toolu_01AAAAAAAAAAAAAAAAAAAAAA'
const OTHER = 'toolu_01BBBBBBBBBBBBBBBBBBBBBB'
const tmps: string[] = []
const tmp = (p: string) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), p)))
  tmps.push(d)
  return d
}
/** `<root>/projects/<slug>/<SID>.jsonl`: the shape Claude Code gives a hook. */
const transcriptIn = (root: string) => {
  const dir = join(root, 'projects', '-srv-proj')
  mkdirSync(dir, { recursive: true })
  return join(dir, `${SID}.jsonl`)
}
const result = (id: string, extra: Record<string, unknown> = {}) =>
  `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }, ...extra })}\n`
const use = (id: string) =>
  `${JSON.stringify({ type: 'assistant', message: { id: 'msg_1', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'touch probe-1' } }] } })}\n`

afterEach(async () => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('safeTranscriptPath: only the shape Claude Code gives a hook', () => {
  const root = '/home/alex/.claude'
  test.each([
    ['relative', `projects/-srv-proj/${SID}.jsonl`],
    ['a dot-dot', `${root}/projects/-srv-proj/../-srv-proj/${SID}.jsonl`],
    ['the wrong file name', `${root}/projects/-srv-proj/other.jsonl`],
    ['not under projects', `${root}/x/-srv-proj/${SID}.jsonl`],
    ['too shallow', `/${SID}.jsonl`],
    ['a nul', `${root}/projects/-srv-proj/${SID}.jsonl\0`],
  ])('refuses %s', (_why, p) => {
    expect(safeTranscriptPath(p, SID, undefined)).toBeUndefined()
  })
  test.each(['', 'a/b', '..', 'x y', 'x'.repeat(101)])('refuses a session id of %j', (sid) => {
    expect(safeTranscriptPath(`${root}/projects/-p/${sid}.jsonl`, sid, undefined)).toBeUndefined()
  })
})

describe('ResultWatch: an exact id, a top-level user record, appended bytes', () => {
  test('the result for the id is found; another id or a nested copy is ignored', () => {
    const f = transcriptIn(tmp('rw-'))
    writeFileSync(f, use(ID))
    const w = new ResultWatch(f, ID)
    expect(w.poll()).toBe(false)
    appendFileSync(f, result(OTHER))
    appendFileSync(f, result(ID, { type: 'api-request-blob' }))
    expect(w.poll()).toBe(false)
    appendFileSync(f, result(ID))
    expect(w.poll()).toBe(true)
  })

  test('only a complete result in the subagent’s own file counts', () => {
    const main = transcriptIn(tmp('rw-'))
    const f = join(dirname(main), SID, 'subagents', 'agent-a1.jsonl')
    expect(safeTranscriptPath(main, SID, 'a1')).toBe(f)
    expect(safeTranscriptPath(main, SID, '../bad')).toBeUndefined()
    mkdirSync(dirname(f), { recursive: true })
    writeFileSync(main, result(ID))
    writeFileSync(f, '')
    const w = new ResultWatch(f, ID)
    const line = result(ID)
    appendFileSync(f, line.slice(0, 40))
    expect(w.poll()).toBe(false)
    appendFileSync(f, line.slice(40))
    expect(w.poll()).toBe(true)
  })

  test('a link is not read', () => {
    const root = tmp('rw-')
    const real = join(root, 'real.jsonl')
    writeFileSync(real, result(ID))
    const f = transcriptIn(root)
    symlinkSync(real, f)
    expect(new ResultWatch(f, ID).poll()).toBe(false)
  })
})
