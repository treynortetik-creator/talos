// gate-reads: evals/reviewer/README.md
// The reviewer eval's scorer and runner (evals/reviewer/README.md), with no model: the matcher (file, lines, severity, the
// must groups), the reader of a reviewer's answer, the case checks (every stored case is well formed and has its patch), and a
// whole run with a stand-in `claude` that answers fixed JSON, so the staging (one commit of the tree before the change, the
// change staged, no history to find the fix in) and the scoring are tested end to end.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { main } from './reviewer-eval.ts'

vi.setConfig({ testTimeout: scaled(60_000), hookTimeout: scaled(60_000) })
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('a run, with a stand-in claude', () => {
  it('stages the tree before the change with the change on top and no history, and scores the answer', () => {
    const T = mkdtempSync(join(tmpdir(), 'reval-'))
    dirs.push(T)
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    }
    const git = (cwd: string, ...a: string[]) => {
      const r = spawnSync('git', a, { cwd, env, encoding: 'utf8' })
      if (r.status !== 0) throw new Error(r.stderr)
      return r.stdout.trim()
    }
    // a repository with history: the base, the buggy change, and a fix the review must not be able to see
    const repo = join(T, 'repo')
    mkdirSync(join(repo, 'src'), { recursive: true })
    git(repo, 'init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'src', 'put.ts'), 'export const ok = 1\n')
    writeFileSync(join(repo, 'CODING_STANDARDS.md'), '# Standards\n')
    mkdirSync(join(repo, 'evals'))
    writeFileSync(join(repo, 'evals', 'answers.md'), 'the answer\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'base')
    const base = git(repo, 'rev-parse', 'HEAD')
    writeFileSync(join(repo, 'src', 'put.ts'), 'export const ok = 1\nexport const bug = 2\n')
    const patch = git(repo, 'diff')
    git(repo, 'commit', '-qam', 'buggy')
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'THE FIX')
    const cases = join(T, 'cases', 'one')
    mkdirSync(cases, { recursive: true })
    writeFileSync(join(cases, 'change.patch'), `${patch}\n`)
    writeFileSync(
      join(cases, 'case.json'),
      JSON.stringify({
        id: 'one',
        title: 'one',
        base,
        buggy: 'b',
        fix: 'f',
        expect: [{ file: 'src/put.ts', severity: 'medium', must: [['bug']] }],
      }),
    )
    // the stand-in writes down where it ran and what it saw, then answers in Claude Code's JSON envelope
    const seen = join(T, 'seen.txt')
    const fake = join(T, 'claude')
    const answer = JSON.stringify({
      findings: [
        {
          id: 'F1',
          severity: 'high',
          file: 'src/put.ts',
          line: 2,
          summary: 'a bug',
          failure_scenario: 'x',
          verdict: 'CONFIRMED',
        },
      ],
    })
    writeFileSync(
      fake,
      `#!/bin/sh\n{ git log --oneline; git diff --cached --name-only; ls; echo "ARGS $*"; } > '${seen}'\nprintf '%s' '${JSON.stringify({ type: 'result', result: answer }).replace(/'/g, "'\\''")}'\n`,
      { mode: 0o755 },
    )
    const prompt = join(T, 'prompt.md')
    writeFileSync(prompt, 'REVIEW PROMPT MARKER\n')
    const out = join(T, 'out')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    // a second case whose patch does not apply: it is incomplete (not a miss), and the run goes on past it
    const broken = join(T, 'cases', 'two')
    mkdirSync(broken, { recursive: true })
    writeFileSync(join(broken, 'change.patch'), 'not a patch\n')
    writeFileSync(
      join(broken, 'case.json'),
      JSON.stringify({
        id: 'two',
        title: 'two',
        base,
        buggy: 'b',
        fix: 'f',
        expect: [{ file: 'x', severity: 'low', must: [['x']] }],
      }),
    )
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const code = main([
      'run',
      '--cases',
      join(T, 'cases'),
      '--repo',
      repo,
      '--claude',
      fake,
      '--out',
      out,
      '--prompt',
      prompt,
      '--claude-args',
      '["--settings","/tmp/no-plugins.json"]',
    ])
    err.mockRestore()
    log.mockRestore()
    expect(code).toBe(0)
    const saw = readFileSync(seen, 'utf8')
    expect(saw).toContain('before the change') // one commit: the tree before the change
    expect(saw).not.toContain('THE FIX')
    expect(saw).not.toContain('buggy')
    expect(saw).toContain('src/put.ts') // the change, staged
    expect(saw).not.toMatch(/^evals$/m) // the eval's own folder is not handed over
    expect(saw).toContain('REVIEW PROMPT MARKER')
    expect(saw).toContain('# Standards') // the pinned standards text, from the repo's HEAD
    expect(saw).toContain('--model fable')
    expect(saw).toContain('--strict-mcp-config') // none of the machine's own MCP servers
    expect(saw).toContain('--settings /tmp/no-plugins.json') // the machine's extra arguments, passed through
    const [run] = readdirSync(out)
    const summary = JSON.parse(readFileSync(join(out, run as string, 'summary.json'), 'utf8'))
    expect(summary).toMatchObject({ cases: 1, hits: 1, recall: 1 })
    expect(summary.incomplete).toEqual([{ id: 'two', reason: expect.stringMatching(/git apply/) }])
    const two = JSON.parse(readFileSync(join(out, run as string, 'two.json'), 'utf8'))
    expect(two.error).toMatch(/git apply/)
    expect(two).toMatchObject({ score: null, incomplete: expect.stringMatching(/staging/) })
  })
})
