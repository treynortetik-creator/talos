// The recorder script (scripts/record-sdk-fixture.ts) refuses to make a model call without --yes-real-model, and says what it would write.
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('record-sdk-fixture', () => {
  it('without --yes-real-model prints its plan, exits 2 and writes nothing', async () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-rec-')))
    dirs.push(d)
    const out = join(d, 'x.jsonl')
    const p = Bun.spawn(['bun', join(import.meta.dir, '..', '..', 'scripts', 'record-sdk-fixture.ts'), '--out', out], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [so, se, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    expect(code).toBe(2)
    expect(so).toContain('ONE real Claude Agent SDK query')
    expect(so).toContain(out)
    expect(se).toContain('--yes-real-model')
    expect(existsSync(out)).toBe(false)
  })
})
