// Ported from t3code apps/server/src/usage/usageTranscriptReader.test.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md); Claude cases only, on bun:test with neutral fixtures
import { afterEach, describe, expect, it } from 'bun:test'
import { rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { listTranscriptFiles, parseClaudeLine, readTranscriptRecords } from '../../src/usage/transcript-reader.ts'
import { appendLines, assistantLine, tmpDir, userLine, writeLines } from './fixtures.ts'

const dirs: string[] = []
const dir = () => {
  const d = tmpDir()
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('one transcript line', () => {
  it('keys a message by messageId:requestId and reads the four channels', () => {
    const [r] = parseClaudeLine(
      assistantLine({ msg: 1, at: '2026-08-01T10:00:00Z', input: 7, cacheNew: 3, cacheRead: 11, output: 2 }),
      {
        entrypoint: null,
      },
    )
    expect(r?.key).toBe('msg_1:req_1')
    expect(r?.tokens).toEqual({ input: 7, cacheNew: 3, cacheRead: 11, output: 2 })
  })

  it('leaves out synthetic models, lines with no timestamp and text that is not JSON', () => {
    const st = { entrypoint: null }
    expect(parseClaudeLine(assistantLine({ msg: 1, at: '2026-08-01T10:00:00Z', model: '<synthetic>' }), st)).toEqual([])
    expect(parseClaudeLine(assistantLine({ msg: 1, at: 'not a time' }), st)).toEqual([])
    expect(parseClaudeLine('{"usage": ', st)).toEqual([])
  })

  it('carries the last named entrypoint to later lines that name none', () => {
    const st = { entrypoint: null as string | null }
    parseClaudeLine(userLine('2026-08-01T10:00:00Z', 'sdk-ts'), st)
    const [r] = parseClaudeLine(assistantLine({ msg: 1, at: '2026-08-01T10:00:01Z' }), st)
    expect(r?.entrypoint).toBe('sdk-ts')
  })
})

describe('reading a file', () => {
  it('resumes from the last whole line and counts only what was added', async () => {
    const f = join(dir(), 's.jsonl')
    writeLines(f, [
      assistantLine({ msg: 1, at: '2026-08-01T10:00:00Z' }),
      assistantLine({ msg: 2, at: '2026-08-01T10:00:01Z' }),
    ])
    const first = await readTranscriptRecords(f)
    expect(first?.records.map((r) => r.key)).toEqual(['msg_1:req_1', 'msg_2:req_2'])
    appendLines(f, [assistantLine({ msg: 3, at: '2026-08-01T10:00:02Z' })])
    const second = await readTranscriptRecords(f, first?.position)
    expect(second?.resumed).toBe(true)
    expect(second?.records.map((r) => r.key)).toEqual(['msg_3:req_3'])
  })

  it('does not resume into a rewritten file (the guard bytes differ) and reads it whole', async () => {
    const f = join(dir(), 's.jsonl')
    writeLines(f, [
      assistantLine({ msg: 1, at: '2026-08-01T10:00:00Z' }),
      assistantLine({ msg: 2, at: '2026-08-01T10:00:01Z' }),
    ])
    const first = await readTranscriptRecords(f)
    writeLines(f, [
      assistantLine({ msg: 8, at: '2026-08-01T11:00:00Z', output: 99 }),
      assistantLine({ msg: 9, at: '2026-08-01T11:00:01Z' }),
      assistantLine({ msg: 10, at: '2026-08-01T11:00:02Z' }),
    ])
    const second = await readTranscriptRecords(f, first?.position)
    expect(second?.resumed).toBe(false)
    expect(second?.records.map((r) => r.key)).toEqual(['msg_8:req_8', 'msg_9:req_9', 'msg_10:req_10'])
  })

  it('keeps an unfinished last line out of the resume offset and reads it again when it is finished', async () => {
    const f = join(dir(), 's.jsonl')
    const whole = assistantLine({ msg: 1, at: '2026-08-01T10:00:00Z' })
    const next = assistantLine({ msg: 2, at: '2026-08-01T10:00:01Z' })
    writeFileSync(f, whole + next.slice(0, next.length - 1)) // no newline yet: a complete JSON object, not yet terminated
    const first = await readTranscriptRecords(f)
    expect(first?.position.resumeOffset).toBe(Buffer.byteLength(whole))
    appendLines(f, ['\n'])
    const second = await readTranscriptRecords(f, first?.position)
    expect(second?.resumed).toBe(true)
    expect(second?.records.map((r) => r.key)).toEqual(['msg_2:req_2'])
  })

  it('carries the entrypoint across a resume, so a line that names none still belongs to its runtime', async () => {
    const f = join(dir(), 's.jsonl')
    writeLines(f, [userLine('2026-08-01T10:00:00Z', 'sdk-ts'), assistantLine({ msg: 1, at: '2026-08-01T10:00:01Z' })])
    const first = await readTranscriptRecords(f)
    appendLines(f, [assistantLine({ msg: 2, at: '2026-08-01T10:00:02Z' })])
    const second = await readTranscriptRecords(f, first?.position)
    expect(second?.records[0]?.entrypoint).toBe('sdk-ts')
  })

  it('skips a line over the cap and says how many (a long line is never read as nothing)', async () => {
    const f = join(dir(), 's.jsonl')
    const big = assistantLine({ msg: 1, at: '2026-08-01T10:00:00Z' }).replace(
      '"message"',
      `"pad":"${'x'.repeat(4000)}","message"`,
    )
    writeLines(f, [big, assistantLine({ msg: 2, at: '2026-08-01T10:00:01Z' })])
    const r = await readTranscriptRecords(f, undefined, { maxLineBytes: 1000 })
    expect(r?.skippedLines).toBe(1)
    expect(r?.records.map((x) => x.key)).toEqual(['msg_2:req_2'])
  })

  it('reads a line that spans several read chunks whole', async () => {
    const f = join(dir(), 's.jsonl')
    const big = assistantLine({ msg: 1, at: '2026-08-01T10:00:00Z' }).replace(
      '"message"',
      `"pad":"${'é'.repeat(300_000)}","message"`,
    )
    writeLines(f, [big, assistantLine({ msg: 2, at: '2026-08-01T10:00:01Z' })])
    const r = await readTranscriptRecords(f)
    expect(r?.skippedLines).toBe(0)
    expect(r?.records.map((x) => x.key)).toEqual(['msg_1:req_1', 'msg_2:req_2'])
  })

  it('returns null for a file it cannot open (never an empty result)', async () => {
    expect(await readTranscriptRecords(join(dir(), 'missing.jsonl'))).toBeNull()
  })
})

describe('listing transcripts', () => {
  it('finds nested .jsonl files newer than the window, in directory order, and nothing else', async () => {
    const d = dir()
    writeLines(join(d, 'a', 'one.jsonl'), [''])
    writeLines(join(d, 'a', 'one.meta.json'), [''])
    writeLines(join(d, 'b', 'two.jsonl.zst'), [''])
    writeLines(join(d, 'c', 'old.jsonl'), [''])
    utimesSync(join(d, 'c', 'old.jsonl'), 1, 1)
    const listed = await listTranscriptFiles(d, Date.parse('2026-01-01T00:00:00Z'))
    expect(listed.files.map((f) => f.path)).toEqual([join(d, 'a', 'one.jsonl')])
    expect(listed.failedPaths).toBe(0)
  })

  it('lists more directories than it reads at once, in directory order', async () => {
    const d = dir()
    for (let i = 0; i < 40; i++) writeLines(join(d, `p${i}`, 'x.jsonl'), [''])
    const listed = await listTranscriptFiles(d, 0)
    expect(listed.files.length).toBe(40)
  })
})
