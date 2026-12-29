// check-no-personal.sh, private-document mode: no line of a private appendix (the "## Appendix P" section of a design
// doc kept outside the repo) may appear anywhere in the repo. The docs are named by CHECK_PRIVATE_DOCS or by the
// gitignored scripts/private-docs.txt, so their paths and contents never land in git.
// gate-reads: scripts/check-no-personal.sh docs/SCHEDULES.md docs/CLAUDE-CODE.md
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const script = join(here, 'check-no-personal.sh')
// the public list's own 15 rules are check-no-personal.test.ts's business: here one that hits nothing
const GENERIC = '.\t-\tzq-nothing-holds-this\n'

// Sample private text, built at run time so this file holds nothing the scan would flag.
const j = (...p: string[]) => p.join('')
const SECRET_LINE = j('On the 3rd the tick hung for ', 'forty minutes in a protected folder.')
const SECRET_ROW = j('| 2026-01-02 | job-', 'xyz stalled at 0% CPU, 0 bytes |')
const privateDoc = [
  '# Design',
  '',
  '## S1. Public part',
  '',
  'This sentence is public and may be copied.',
  '',
  j('## Appendix', ' P: PRIVATE evidence'),
  '',
  SECRET_LINE,
  SECRET_ROW,
  '- ok', // too short to be a reliable signal: ignored
  '',
].join('\n')

function run(files: Record<string, string>, content = privateDoc) {
  const outside = mkdtempSync(join(tmpdir(), 'cpd-'))
  try {
    const root = join(outside, 'repo')
    const doc = join(outside, 'design.md')
    writeFileSync(doc, content)
    const scripts = join(root, 'scripts')
    mkdirSync(scripts, { recursive: true })
    writeFileSync(join(scripts, 'check-no-personal.sh'), readFileSync(script))
    writeFileSync(join(scripts, 'denylist.generic.txt'), GENERIC)
    for (const [p, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, p)), { recursive: true })
      writeFileSync(join(root, p), content)
    }
    const env = { ...process.env, CHECK_PRIVATE_DOCS: doc }
    const r = spawnSync('bash', [join(scripts, 'check-no-personal.sh'), root], { encoding: 'utf8', env })
    return { code: r.status, out: `${r.stdout}${r.stderr}` }
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
}

describe('check-no-personal.sh: private appendix lines', () => {
  it('passes when only the public part of the doc is copied', () => {
    const r = run({ 'docs/X.md': 'This sentence is public and may be copied.\n' })
    expect(r.code).toBe(0)
  })
  it('fails when a private line is copied, via CHECK_PRIVATE_DOCS', () => {
    const r = run({ 'docs/X.md': `intro\n${SECRET_LINE}\n` })
    expect(r.code).toBe(1)
    expect(r.out).toContain('docs/X.md:2')
    expect(r.out).not.toContain('forty minutes') // only file:line, never the private text
  })
  it('fails when a private doc is named but has no Appendix P (a renamed heading must not silently pass)', () => {
    expect(run({}, '# nothing private here\n').code).toBe(2)
  })
})
