// scripts/stamp-personal-ok.sh against a scratch bare remote and clone. Only synthetic private rules are used.
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { here, setup } from './personal-watch-fixture'

type E = ReturnType<typeof setup>

const STUB_LIST = '# stub private list for the test\n.\ti\tquillmoor[ -]ventures\n'

// A fixture scripts/ folder: the real stamp script next to a stub scanner (or the real one) and a stub private list.
// Stub scanner modes (env STUB_MODE): "hit" prints hits and exits 1, "rc" exits 3 silently, "noise" prints and exits 0, else passes.
function fixture(e: E, opts: { real?: boolean; list?: boolean } = {}) {
  const dir = join(e.root, 'fx', 'scripts')
  mkdirSync(dir, { recursive: true })
  copyFileSync(join(here, 'stamp-personal-ok.sh'), join(dir, 'stamp-personal-ok.sh'))
  if (opts.real) {
    for (const f of ['check-no-personal.sh', 'check-ref-personal.sh']) copyFileSync(join(here, f), join(dir, f))
    // of the committed public list only its first rule, email addresses: each of the 15 costs every scan as much again
    const rules = readFileSync(join(here, 'denylist.generic.txt'), 'utf8').split('\n')
    writeFileSync(join(dir, 'denylist.generic.txt'), `${rules.find((l) => l !== '' && !l.startsWith('#'))}\n`)
  } else {
    writeFileSync(
      join(dir, 'check-ref-personal.sh'),
      `#!/bin/bash
case "\${STUB_MODE:-}" in
  hit) echo "abcdef123456 src/leak.ts:3 [rule]"; echo "abcdef123456 my dir/a b.ts:4 [rule]"; echo "abcdef123456 <path hidden #1>@abcdef123456:2 [rule]"; echo "SECRET-VALUE-TEXT"; exit 1 ;;
  rc) exit 3 ;;
  noise) echo "warning: something"; exit 0 ;;
esac
exit 0
`,
    )
  }
  if (opts.list !== false) writeFileSync(join(dir, 'personal-denylist.txt'), STUB_LIST)
  return dir
}

function stamp(e: E, dir: string, arg: string, mode = '', extra: Record<string, string> = {}) {
  const r = spawnSync('bash', [join(dir, 'stamp-personal-ok.sh'), '--repo', e.dev, arg], {
    cwd: e.root,
    env: { ...e.env, STUB_MODE: mode, ...extra },
    encoding: 'utf8',
  })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

const stamped = (e: E, tip: string) => e.git(e.dev, 'ls-remote', 'origin', `refs/personal-ok/${tip}`)
const allStamps = (e: E) => e.git(e.dev, 'ls-remote', 'origin', 'refs/personal-ok/*')

function branchTip(e: E) {
  e.git(e.dev, 'checkout', '-q', '-b', 'work')
  return e.commit({ 'src/new.ts': 'export const n = 1\n' }, 'add new')
}

describe('stamp-personal-ok.sh', () => {
  it('neither a shadow tag nor environment overrides can skip the scan or leak matched text', () => {
    const e = setup()
    const dir = fixture(e)
    const tip = branchTip(e)
    // a tag "origin/main" at the tip: the short name origin/main would resolve to it and empty the range
    e.git(e.dev, 'tag', 'origin/main', tip)
    const r = stamp(e, dir, tip, 'hit', { STAMP_SCAN_CMD: 'true', CHECK_REF_PERSONAL: 'true' })
    expect(r.code).toBe(1)
    expect(r.out).toContain('src/leak.ts:3')
    expect(r.out + r.err).not.toContain('SECRET-VALUE-TEXT')
    expect(r.out + r.err).not.toContain('[rule]')
    expect(allStamps(e)).toBe('')
  })

  it('stamps nothing when the scan exits non-zero with no output, nor when a clean exit still printed lines', () => {
    const e = setup()
    const dir = fixture(e)
    const tip = branchTip(e)
    const rc = stamp(e, dir, tip, 'rc')
    expect(rc.code).toBe(1)
    expect(stamp(e, dir, tip, 'noise').code).toBe(1)
    expect(allStamps(e)).toBe('')
  })

  it('refuses without a private list', () => {
    const e = setup()
    const dir = fixture(e, { list: false })
    const tip = branchTip(e)
    const r = stamp(e, dir, tip)
    expect(r.code).toBe(1)
    expect(allStamps(e)).toBe('')
  })

  it('with the REAL scanner, a generic-rule hit in a middle commit message stops the stamp', () => {
    const e = setup()
    const dir = fixture(e, { real: true })
    e.git(e.dev, 'checkout', '-q', '-b', 'work')
    e.commit({ 'src/a.ts': 'export const a = 2\n' }, 'first')
    e.commit({ 'src/b.ts': 'export const b = 2\n' }, `mail bob${'@'}corp-mail.io about it`)
    const tip = e.commit({ 'src/c.ts': 'export const c = 2\n' }, 'last')
    const r = stamp(e, dir, tip)
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/\.commit-message\.[0-9a-f]{12}:1/)
    expect(r.out + r.err).not.toContain('corp-mail')
    expect(allStamps(e)).toBe('')
    // and a clean branch with the same real scanner does stamp
    e.git(e.dev, 'checkout', '-q', '-b', 'clean', 'main')
    const clean = e.commit({ 'src/d.ts': 'export const d = 2\n' }, 'clean change')
    const ok = stamp(e, dir, clean)
    expect(ok.code, ok.out + ok.err).toBe(0)
    expect(stamped(e, clean)).not.toBe('')
    expect(e.git(e.remote, 'cat-file', '-t', `refs/personal-ok/${clean}`)).toBe('tag')
    expect(e.git(e.remote, 'rev-parse', `refs/personal-ok/${clean}^{commit}`)).toBe(clean)
  })
})
