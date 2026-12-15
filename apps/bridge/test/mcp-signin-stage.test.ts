// R2-1: the MCP sign-in files carry a login or page address. Their half-written name must fall under the `<name>.*` deny, so they are
// staged as `<name>.<id>.tmp` next to the final file, never as a hidden `.<id>.tmp` that no deny rule names.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { diskSync, writeJsonAtomic } from '../src/fsutil.ts'

const realWrite = diskSync.write
afterEach(() => {
  diskSync.write = realWrite
})

describe('the sign-in files are staged under their own name', () => {
  test('a `stem` write is half-written as <name>.<id>.tmp, and a plain one is not', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-stage-'))
    mkdirSync(join(dir, 'run'))
    const seen: string[][] = []
    diskSync.write = (fd, bytes, at) => {
      seen.push(readdirSync(join(dir, 'run')))
      return realWrite(fd, bytes, at)
    }
    try {
      writeJsonAtomic(join(dir, 'run', 'main-command-answer'), { url: 'x' }, 0o600, { durable: true, stem: true })
      expect(seen.flat().length).toBeGreaterThan(0)
      for (const n of seen.flat()) expect(n).toMatch(/^main-command-answer\.[a-z0-9]+\.tmp$/)
      seen.length = 0
      writeJsonAtomic(join(dir, 'run', 'other'), {}, 0o600, { durable: true })
      for (const n of seen.flat().filter((x) => !x.startsWith('main-command-answer')))
        expect(n).toMatch(/^\.[a-z0-9]+\.tmp$/)
      expect(readdirSync(join(dir, 'run')).sort()).toEqual(['main-command-answer', 'other'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('every writer of the four sign-in files stages with `stem`', async () => {
    const src = (f: string) => Bun.file(join(import.meta.dir, '..', 'src', f)).text()
    for (const f of ['session/sdk-main-command.ts', 'session/mcp-signin-needs.ts']) {
      const text = await src(f)
      const writes = text.split('writeJsonAtomic(').slice(1)
      expect(writes.length).toBeGreaterThan(0)
      for (const w of writes) expect(w.slice(0, w.indexOf('\n  }') > 0 ? 400 : 400)).toContain('stem: true')
    }
  })
})
