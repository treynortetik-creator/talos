// kit/ is a payload for a new owner's agent folder, and talos-app's kit/ is its source. Agents working in THIS repo must not load its instructions,
// skills or move its files. Claude Code loads a nested CLAUDE.md when a file in that folder is read, and nested .claude/skills the
// same way, so the repo's checked-in .claude/settings.json switches them off. These tests keep that true as the kit changes.
//
// Facts checked against Claude Code 2.1.317 (its docs page "How Claude remembers your project" and the CLI's settings schema):
//   claudeMdExcludes   array of globs (picomatch in the CLI; node's path.matchesGlob agrees for these patterns) against absolute CLAUDE.md paths (`**` does not cross a dot folder, hence the dot-ancestor variants); honoured in project settings.
//   skillOverrides     object keyed by skill NAME, value "off" hides the skill from the model and the / menu.
//   Nothing excludes a nested .claude/agents folder or a nested skills folder by path: that is a residual risk, pinned below.
// gate-reads: .claude/settings.json CLAUDE.md kit/*CLAUDE.md kit/.claude/* scripts/check-no-personal.sh scripts/denylist.generic.txt
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ROOT } from './size-report.ts'

describe('denylist scope for kit/', () => {
  // Fixtures are assembled from parts so this file does not itself contain an address or chat id the repo-wide check would flag.
  const at = '@'
  const acme = `dana${at}acme.com`
  const real = `jordan${at}gmail.com`
  const chat = (id: string) => `{"chat_${'id'}": ${id}}\n`
  function check(files: Record<string, string>): { code: number; err: string } {
    const root = mkdtempSync(join(tmpdir(), 'dl-'))
    try {
      for (const [name, body] of Object.entries(files)) {
        mkdirSync(join(root, name, '..'), { recursive: true })
        writeFileSync(join(root, name), body)
      }
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_') && k !== 'CHECK_EXTRA_RULES'),
      )
      try {
        execFileSync('bash', [join(ROOT, 'scripts/check-no-personal.sh'), root], {
          env: { ...env, CHECK_NO_GIT: '1' },
          encoding: 'utf8',
          stdio: 'pipe',
        })
        return { code: 0, err: '' }
      } catch (e) {
        const x = e as { status: number; stderr: string }
        return { code: x.status, err: x.stderr }
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  it('still refuses a real-looking email in kit/', () => {
    const r = check({ 'kit/a.md': `mail ${real}\n` })
    expect(r.code).toBe(1)
    expect(r.err).toContain('kit/a.md:1')
  })

  it('still refuses another chat id in kit/', () => {
    const r = check({ 'kit/a.md': chat('987654321') })
    expect(r.code).toBe(1)
    expect(r.err).toContain('kit/a.md:1')
  })

  it('does not let acme.com or the fake id through in a file outside kit/', () => {
    // acme.com is only fictional inside the kit; the allowance must not leak to the rest of the repo
    expect(check({ 'docs/a.md': `${acme}\n` }).code).toBe(1)
    expect(check({ 'docs/a.md': chat('123456789') }).code).toBe(1)
  })
})
