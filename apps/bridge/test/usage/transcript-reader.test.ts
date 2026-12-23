// Ported from t3code apps/server/src/usage/usageTranscriptReader.test.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md); Claude cases only, on bun:test with neutral fixtures
import { afterEach, describe, expect, it } from 'bun:test'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readTranscriptRecords } from '../../src/usage/transcript-reader.ts'
import { appendLines, assistantLine, tmpDir, writeLines } from './fixtures.ts'

const dirs: string[] = []
const dir = () => {
  const d = tmpDir()
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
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
})
