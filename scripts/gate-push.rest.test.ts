import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fakeTool } from './fake-tool'
import { setup } from './gate-push-helpers'

/** bun under the gate: `run` (the whole bridge suite) writes itself down, passes, or fails with BUN_OUT printed */
const stubBun = (r: ReturnType<typeof setup>) =>
  fakeTool(
    join(r.T, 'bin'),
    'bun',
    '#!/bin/sh\ncase "$1" in\n  --version) echo 1.4.4 ;;\n  -e) echo 3.51.0 ;;\n  run | test) echo "bun $* CI=$CI" >> "$CALLS"; [ -n "$BUN_OUT" ] && { printf \'%s\\n\' "$BUN_OUT"; exit 1; } ;;\nesac\nexit 0\n',
  )

describe('the whole bridge suite a gate passed is written down for CI to reuse (scripts/ci-local/jobs-check.sh, reuse_gate_step)', () => {
  const BRIDGE = { 'apps/bridge/src/mine.ts': 'export const x = 1\n' } // anything under apps/bridge/ runs the whole bridge suite

  it('a later failure invalidates a cached pass for the same commit, and a push whose gate fails moves nothing', () => {
    const r = setup()
    stubBun(r)
    r.change(r.clone, BRIDGE)
    const base = r.ok(r.clone, 'rev-parse', 'origin/main')
    const record = join(r.T, 'cache/gate-results', r.ok(r.clone, 'rev-parse', 'HEAD'), 'bun-all')
    const gate = (e: Record<string, string> = {}) =>
      spawnSync('bash', ['scripts/gate.sh', '--base', base], {
        cwd: r.clone,
        env: { ...r.env, GATE_CARRY: '0', ...e }, // every run here runs the suite
        encoding: 'utf8',
      })
    expect(gate().status).toBe(0)
    const pass = readFileSync(record, 'utf8')
    const log = readFileSync(/^log=(.+)$/m.exec(pass)?.[1] ?? '')
    expect(pass).toContain(`log_sha=${createHash('sha256').update(log).digest('hex')}`)
    expect(gate({ BUN_OUT: 'bun: red' }).status).toBe(1)
    expect(existsSync(record)).toBe(false)
    const push = r.gatePush({ BUN_OUT: 'bun: red', GATE_CARRY: '0' })
    expect(push.code, push.err).toBe(1)
    expect(push.err).toContain('the gate failed')
    expect(r.ok(r.origin, 'log', '-1', '--format=%s', 'main')).toBe('base')
  })
})
