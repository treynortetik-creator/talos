import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

test('permission diagnostics disclose neither input values nor arbitrary key names', () => {
  const home = mkdtempSync(join(tmpdir(), 'trace-'))
  try {
    const tx = join(home, 'session.jsonl')
    const trace = join(home, 'trace.txt')
    const block = { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'private-tx', 'private key': 1 } }
    writeFileSync(tx, `${JSON.stringify({ type: 'assistant', message: { content: [block] } })}\n`)
    const hooks = resolve(import.meta.dir, '../../../kit/hooks')
    const script = `import sys
sys.path.insert(0,sys.argv[1])
from _talos_common import Watcher
Watcher(dict(tool_name='Bash',tool_input={'command':'private-hook'},transcript_path=sys.argv[2])).done()`
    const r = Bun.spawnSync(['python3', '-B', '-c', script, hooks, tx], {
      env: { PATH: process.env.PATH ?? '', HOME: home, TALOS_PERMISSION_HOOK_TRACE: trace },
    })
    expect(r.exitCode, r.stderr.toString()).toBe(0)
    const report = readFileSync(trace, 'utf8')
    expect(report).toContain('input-differs')
    expect(report).not.toContain('private')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
