// gate-reads: evals/reviewer/README.md
// The reviewer eval's scorer and runner (evals/reviewer/README.md), with no model: the matcher (file, lines, severity, the
// must groups), the reader of a reviewer's answer, the case checks (every stored case is well formed and has its patch), and a
// whole run with a stand-in `claude` that answers fixed JSON, so the staging (one commit of the tree before the change, the
// change staged, no history to find the fix in) and the scoring are tested end to end.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { buildPrompt, cleanUp, compare, HELD_OUT, loadCases, main } from './reviewer-eval.ts'
import { type Case, caseProblems, meets, parseReview, scoreCase, scoreRun } from './reviewer-eval-score.ts'

const here = dirname(fileURLToPath(import.meta.url))
vi.setConfig({ testTimeout: scaled(60_000), hookTimeout: scaled(60_000) })
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const c: Case = {
  id: 'x',
  title: 'x',
  base: 'b',
  buggy: 'u',
  fix: 'f',
  expect: [
    {
      file: 'apps/bridge/src/files/put.ts',
      lines: [50, 60],
      severity: 'high',
      must: [
        ['fold', 'NFKC'],
        ['AGENTS', 'instruction'],
      ],
    },
  ],
  decoys: [{ must: [['typo']] }],
}
const f = (o: Record<string, unknown> = {}) => ({
  id: 'F1',
  severity: 'high',
  file: 'apps/bridge/src/files/put.ts',
  line: 55,
  summary: 'The instruction-file check does not fold case like the disk does',
  failure_scenario: 'AGENTſ.md passes and opens as AGENTS.md',
  ...o,
})

describe('the matcher', () => {
  it('a finding in the file and lines, at the severity, matching every group, meets the expected finding', () => {
    expect(meets(f(), c.expect[0] as never)).toBe(true)
    expect(meets(f({ file: './apps/bridge/src/files/put.ts' }), c.expect[0] as never)).toBe(true)
    expect(meets(f({ line: 69 }), c.expect[0] as never)).toBe(true) // within ten lines of the range
  })

  it('another file, lines far off, two steps below the severity, an unknown severity, or a group with no match does not', () => {
    expect(meets(f({ file: 'apps/bridge/src/files/service.ts' }), c.expect[0] as never)).toBe(false)
    expect(meets(f({ line: 200 }), c.expect[0] as never)).toBe(false)
    expect(meets(f({ severity: 'medium' }), c.expect[0] as never)).toBe(true) // one step below still found the bug
    expect(meets(f({ severity: 'low' }), c.expect[0] as never)).toBe(false)
    expect(meets(f({ severity: 'blocker' }), c.expect[0] as never)).toBe(false)
    expect(
      meets(f({ summary: 'names are not checked', failure_scenario: 'AGENTS.md is uploaded' }), c.expect[0] as never),
    ).toBe(false)
  })

  it('scores a case: hit, near, the findings that met nothing, decoys; and a run: recall and severity agreement', () => {
    const hit = scoreCase(c, {
      findings: [f(), f({ id: 'F2', file: 'other.ts', summary: 'a typo', failure_scenario: '' })],
    })
    expect(hit).toMatchObject({
      hit: true,
      matched: ['F1'],
      unmatched: 1,
      decoysFlagged: 1,
      severityExact: 1,
      hitAtTop: true,
    })
    const near = scoreCase(c, { findings: [f({ summary: 'something else', failure_scenario: 'nothing' })] })
    expect(near.hit).toBe(false)
    expect(near.near?.id).toBe('F1')
    const miss = scoreCase(c, { findings: [] })
    expect(miss).toMatchObject({ hit: false, near: null, findings: 0 })
    const run = scoreRun([hit, near, miss])
    expect(run).toMatchObject({ cases: 3, hits: 1, severityAgreement: 1, hitAtTop: 1 })
    expect(run.recall).toBeCloseTo(1 / 3)
  })

  it('severity agreement counts a matched finding at the expected severity; one above or below is counted apart', () => {
    const medium = { ...c, expect: [{ ...(c.expect[0] as object), severity: 'medium' }] } as Case
    expect(scoreCase(medium, { findings: [f({ severity: 'medium' })] })).toMatchObject({ severityExact: 1 })
    expect(scoreCase(medium, { findings: [f({ severity: 'high' })] })).toMatchObject({
      severityExact: 0,
      severityOver: 1,
    })
    expect(scoreCase(medium, { findings: [f({ severity: 'LOW' })] })).toMatchObject({ severityUnder: 1, hit: true })
    const run = scoreRun([
      scoreCase(medium, { findings: [f({ severity: 'medium' })] }),
      scoreCase(medium, { findings: [f()] }),
    ])
    expect(run).toMatchObject({ severityAgreement: 0.5, severityOverShare: 0.5 })
  })

  it('`any`: a change with several real bugs is a hit when one is found, and each one found counts toward finding recall', () => {
    const two: Case = {
      ...c,
      expect_mode: 'any',
      expect: [c.expect[0] as never, { file: 'b.ts', severity: 'high', must: [['race']] }],
    }
    const one = scoreCase(two, { findings: [f()] })
    expect(one).toMatchObject({ hit: true, matched: ['F1', null] })
    const both = scoreCase(two, {
      findings: [f(), f({ id: 'F2', file: 'b.ts', summary: 'a race', failure_scenario: 'two at once' })],
    })
    expect(scoreRun([one, both]).findingRecall).toBeCloseTo(3 / 4)
    // `all` (the default) needs both; one finding never meets two expected ones
    expect(scoreCase({ ...two, expect_mode: 'all' }, { findings: [f()] }).hit).toBe(false)
  })

  it('hit@5 and precision@5 read only the first five findings, in the order given', () => {
    const noise = (i: number) => f({ id: `N${i}`, file: 'other.ts', summary: 'style', failure_scenario: 'none' })
    const late = scoreCase(c, { findings: [noise(1), noise(2), noise(3), noise(4), noise(5), f({ id: 'F9' })] })
    expect(late).toMatchObject({ hit: true, hitAtTop: false, topMatched: 0, topCount: 5 })
    const first = scoreCase(c, { findings: [f(), noise(1)] })
    expect(first).toMatchObject({ hitAtTop: true, topMatched: 1, topCount: 2 })
    expect(scoreRun([late, first]).precisionAtTop).toBeCloseTo(1 / 7)
  })

  it('an expected finding may name several files', () => {
    const e = { ...c.expect[0], file: ['a/one.ts', 'apps/bridge/src/files/put.ts'] }
    expect(meets(f(), e as never)).toBe(true)
  })
})

describe("reading a reviewer's answer", () => {
  it('takes plain JSON, JSON in a fence or after a sentence, and nothing else', () => {
    const j = { reviewed: [], findings: [f()], not_checked: [] }
    expect(parseReview(JSON.stringify(j))?.findings).toHaveLength(1)
    expect(parseReview(`Here it is:\n\`\`\`json\n${JSON.stringify(j)}\n\`\`\``)?.findings).toHaveLength(1)
    expect(parseReview(`I found {braces} in prose first. ${JSON.stringify(j)} done`)?.findings).toHaveLength(1)
    expect(parseReview('no review here')).toBeNull()
  })
})

describe('the cases', () => {
  it('every stored case is well formed and has its patch', () => {
    const all = loadCases(join(here, '..', 'evals', 'reviewer', 'cases'))
    expect(all.length).toBeGreaterThanOrEqual(10)
    for (const x of all) expect(x.problems, x.c.id).toEqual([])
  })

  it('a case with no file, a bad severity or a bad pattern is not', () => {
    expect(caseProblems({ id: 'a', title: 'a', base: 'b', buggy: 'c', fix: 'd', expect: [] })).toContain('no expect')
    const bad = caseProblems({
      id: 'a',
      title: 'a',
      base: 'b',
      buggy: 'c',
      fix: 'd',
      expect: [{ file: 'FILL IN', severity: 'huge', must: [['(']] }],
    })
    expect(bad.join('\n')).toMatch(/no file[\s\S]*severity[\s\S]*bad pattern/)
  })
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

describe('cleaning up a case', () => {
  it('a temp folder that will not go is retried, then left and named: it never ends the run', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const calls: unknown[] = []
    expect(() =>
      cleanUp('/nowhere/x', ((_p: string, o: unknown) => {
        calls.push(o)
        throw Object.assign(new Error('ENOTEMPTY: directory not empty'), { code: 'ENOTEMPTY' })
      }) as never),
    ).not.toThrow()
    expect(calls[0]).toMatchObject({ recursive: true, force: true, maxRetries: 5 })
    expect(err.mock.calls.join(' ')).toContain('left in place')
    err.mockRestore()
    expect(() => main(['run', '--claude-args', 'not json'])).toThrow('JSON array of strings')
  })
})

describe('comparing two runs, paired', () => {
  const T = mkdtempSync(join(tmpdir(), 'reval-pair-cmp-'))
  dirs.push(T)
  const mk = (id: string, hit: boolean) => scoreCase({ ...c, id }, { findings: hit ? [f()] : [] })
  const put = (d: string, ids: Array<[string, boolean]>, extra: Record<string, unknown> = {}) => {
    mkdirSync(join(T, d), { recursive: true })
    writeFileSync(join(T, d, 'summary.json'), JSON.stringify({ ...scoreRun(ids.map(([i, h]) => mk(i, h))), ...extra }))
  }
  it('reports recall over the cases complete in BOTH runs, and lists the unpaired ones apart', () => {
    put(
      'a',
      [
        ['x', true],
        ['y', true],
        ['z', true],
      ],
      { incomplete: [] },
    )
    put(
      'b',
      [
        ['x', false],
        ['w', true],
      ],
      { incomplete: [{ id: 'y', reason: 'timeout' }] },
    )
    const lines = compare(join(T, 'a'), join(T, 'b'))
    expect(lines).toContain('paired over 1 cases (complete in both runs)')
    expect(lines).toContain('recall: 100% -> 0%') // x alone; the whole-run figures (3/3 and 1/2) would say 100% -> 50%
    const un = lines.find((l) => l.startsWith('unpaired:')) ?? ''
    expect(un).toContain('y (incomplete in the second run)')
    expect(un).toContain('z (first run only)')
    expect(un).toContain('w (second run only)')
    expect(un).not.toContain('x (')
  })

  it('shows spend with the cases whose spend is unknown', () => {
    put('a', [['x', true]], { spend: { turns: 10, cost_usd: 1, unknown: [] } })
    put('b', [['x', true]], { spend: { turns: 9, cost_usd: 0.5, unknown: ['t1', 't2'] } })
    expect(compare(join(T, 'a'), join(T, 'b'))).toContain(
      'spend: turns 10, $1.00 -> turns 9, $0.50 (lower bound: unknown for 2)',
    )
  })

  it('warns loudly when the two runs pinned another HEAD or other standards, and says when it cannot tell', () => {
    const pins = (head: string, std: string) => ({
      pins: { head, standards_sha256: std, catalog_sha256: 'c', prompt_sha256: 'p' },
    })
    put('a', [['x', true]], pins('h1', 's1'))
    put('b', [['x', true]], pins('h2', 's1'))
    expect(compare(join(T, 'a'), join(T, 'b'))[0]).toMatch(/^WARNING: .*HEAD/)
    put('b', [['x', true]], pins('h1', 's2'))
    expect(compare(join(T, 'a'), join(T, 'b'))[0]).toMatch(/^WARNING: .*STANDARDS/)
    put('b', [['x', true]], pins('h1', 's1'))
    expect(compare(join(T, 'a'), join(T, 'b')).join('\n')).not.toMatch(/WARNING/)
    put('b', [['x', true]])
    expect(compare(join(T, 'a'), join(T, 'b'))[0]).toMatch(/^WARNING: .*not recorded/)
  })
})

describe('comparing two runs', () => {
  it('puts each case and the totals side by side', () => {
    const T = mkdtempSync(join(tmpdir(), 'reval-cmp-'))
    dirs.push(T)
    const put = (d: string, s: ReturnType<typeof scoreRun>) => {
      mkdirSync(join(T, d), { recursive: true })
      writeFileSync(join(T, d, 'summary.json'), JSON.stringify(s))
    }
    put('before', scoreRun([scoreCase(c, { findings: [] })]))
    put('after', scoreRun([scoreCase(c, { findings: [f()] })]))
    const lines = compare(join(T, 'before'), join(T, 'after'))
    expect(lines.find((l) => l.startsWith('x |'))).toMatch(/MISS .* \| HIT top=y n=1/)
    expect(lines).toContain('recall: 0% -> 100%')
    expect(lines).toContain('spend: - -> -') // a run from before the summary had spend
  })
})

// ---- the paired pilot: --select, spend and the held-out split, and incomplete runs
const OLD_PROMPT = `REVIEW PROMPT MARKER

## What a finding is

A finding names a line.

## Where defects hide (check each that applies)

1. OLD CHECKLIST FENCES: a check on a path.
2. OLD CHECKLIST TRUST: a replayed request.

## Output

Output only JSON.
`
const STD = '# Standards\n\n### Races\n\n- **Rule:** STANDARDS MARKER second process.\n- **Test:** twice.\n'
const CAT =
  '| id | class | trigger | check | incident |\n|---|---|---|---|---|\n| R-1 | Races | `/sqlite/i` | Interleave two writers. | commit abcdef1 |\n'

describe('building the prompt for the paired pilot', () => {
  it('both arms hold the pinned standards; the selected arm swaps only the checklist section for the selection', () => {
    const plain = buildPrompt(OLD_PROMPT, STD)
    const sel = buildPrompt(OLD_PROMPT, STD, '## Reliability checklist\n\n| R-1 | Races | Interleave two writers. |\n')
    for (const p of [plain, sel]) {
      expect(p).toContain('STANDARDS MARKER second process.')
      expect(p).toContain('REVIEW PROMPT MARKER')
      expect(p).toMatch(/## Output\n\nOutput only JSON\./)
    }
    expect(plain).toContain('OLD CHECKLIST FENCES')
    expect(sel).not.toContain('OLD CHECKLIST')
    expect(sel).not.toContain('Where defects hide (check each')
    expect(sel).toContain('| R-1 | Races |')
    expect(sel).not.toContain('abcdef1')
    // the pair differs only in the checklist: cut that section from both and what is left is one text
    const cut = (t: string, from: RegExp) => t.replace(from, '<CHECKLIST>\n\n')
    expect(cut(plain, /## Where defects hide[^\n]*\n[\s\S]*?(?=## The failure classes)/)).toBe(
      cut(sel, /## Where defects hide[^\n]*\n[\s\S]*?(?=## The failure classes)/),
    )
  })

  it('a prompt with no checklist section cannot be swapped: an error, not a silent no-op', () => {
    expect(() => buildPrompt('no sections here\n', STD, 'rows')).toThrow(/Where defects hide/)
    expect(buildPrompt('no sections here\n', STD)).toContain('STANDARDS MARKER') // the plain arm just appends
  })

  it('names the four held-out cases of the README', () => {
    const readme = readFileSync(join(here, '..', 'evals', 'reviewer', 'README.md'), 'utf8')
    expect(HELD_OUT).toHaveLength(4)
    for (const id of HELD_OUT) expect(readme).toContain(`\`${id}\``)
  })
})

describe('a paired run with a stand-in claude', () => {
  const T = mkdtempSync(join(tmpdir(), 'reval-pair-'))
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
  /** A repository whose HEAD holds the standards and the catalog; each file in `edits` becomes one change's patch. */
  function fixture(name: string, withStandards = true, catalog = CAT) {
    const repo = join(T, name, 'repo')
    mkdirSync(join(repo, 'src'), { recursive: true })
    mkdirSync(join(repo, 'docs'), { recursive: true })
    git(repo, 'init', '-q', '-b', 'main')
    for (const f of ['put', 'mt', 'junk']) writeFileSync(join(repo, 'src', `${f}.ts`), 'export const ok = 1\n')
    if (withStandards) writeFileSync(join(repo, 'CODING_STANDARDS.md'), STD)
    writeFileSync(join(repo, 'docs', 'RELIABILITY.md'), catalog)
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'base')
    const base = git(repo, 'rev-parse', 'HEAD')
    const patches: Record<string, string> = {}
    for (const f of ['put', 'mt', 'junk']) {
      writeFileSync(join(repo, 'src', `${f}.ts`), 'export const ok = 1\nopen(sqlite)\n')
      patches[f] = `${git(repo, 'diff')}\n`
      git(repo, 'checkout', '-q', '--', '.')
    }
    const cases = join(T, name, 'cases')
    const addCase = (id: string, patch: string, file: string) => {
      mkdirSync(join(cases, id), { recursive: true })
      writeFileSync(join(cases, id, 'change.patch'), patch)
      writeFileSync(
        join(cases, id, 'case.json'),
        JSON.stringify({
          id,
          title: id,
          base,
          buggy: 'b',
          fix: 'f',
          expect: [{ file, severity: 'medium', must: [['bug']] }],
        }),
      )
    }
    addCase('one', patches.put as string, 'src/put.ts')
    addCase('wsl-mount-propagation', patches.put as string, 'src/put.ts') // a held-out id
    addCase('miss', patches.put as string, 'src/other.ts')
    addCase('maxturns', patches.mt as string, 'src/mt.ts')
    addCase('junk', patches.junk as string, 'src/junk.ts')
    addCase('broken', 'not a patch\n', 'src/put.ts')
    return { repo, cases, seen: join(T, name, 'seen') }
  }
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
  const reply = (o: Record<string, unknown>) => JSON.stringify({ type: 'result', ...o }).replace(/'/g, "'\\''")
  /** The stand-in answers by the file the staged change touches, and writes down the prompt it was given. */
  function fakeClaude(seen: string): string {
    mkdirSync(seen, { recursive: true })
    const fake = join(dirname(seen), 'claude')
    writeFileSync(
      fake,
      [
        '#!/bin/sh',
        `printf '%s' "$2" > '${seen}'/"$(git diff --cached --name-only | tr '/' '_')".txt`,
        'case "$(git diff --cached --name-only)" in',
        `  src/mt.ts) printf '%s' '${reply({ subtype: 'error_max_turns', is_error: false, num_turns: 61, total_cost_usd: 1.5 })}' ;;`,
        `  src/junk.ts) printf '%s' '${reply({ result: 'sorry, no json' })}' ;;`, // an answer that reports no usage
        `  *) printf '%s' '${reply({ result: answer, num_turns: 7, total_cost_usd: 0.25 })}' ;;`,
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    )
    return fake
  }
  function go(name: string, extra: string[], f = fixture(name)) {
    const out = join(T, name, 'out')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const code = main([
      'run',
      '--cases',
      f.cases,
      '--repo',
      f.repo,
      '--claude',
      fakeClaude(f.seen),
      '--out',
      out,
      '--prompt',
      join(T, 'old-prompt.md'),
      ...extra,
    ])
    const printed = log.mock.calls.join('\n')
    const errors = err.mock.calls.join('\n')
    log.mockRestore()
    err.mockRestore()
    const [run] = readdirSync(out)
    const summary = JSON.parse(readFileSync(join(out, run as string, 'summary.json'), 'utf8'))
    return { code, summary, printed, errors, f, dir: join(out, run as string) }
  }
  writeFileSync(join(T, 'old-prompt.md'), OLD_PROMPT)
  const promptOf = (f: { seen: string }, file: string) => readFileSync(join(f.seen, `${file}.txt`), 'utf8')

  it('--select (a bare flag before another option) sends the selected rows in place of the old checklist, with no incident ref', () => {
    const r = go('sel', ['--select', '--case', 'one'])
    expect(r.code).toBe(0)
    const p = promptOf(r.f, 'src_put.ts')
    expect(p).toContain('REVIEW PROMPT MARKER')
    expect(p).toContain('| R-1 | Races | Interleave two writers. |')
    expect(p).toContain('STANDARDS MARKER second process.')
    expect(p).not.toContain('OLD CHECKLIST')
    expect(p).not.toContain('abcdef1')
    expect(r.summary).toMatchObject({ select: true, cases: 1, hits: 1 })
    expect(r.summary.usage[0].selected).toEqual(['R-1'])
  })

  it('without --select the old checklist stays, the standards are there all the same, and no rows are sent', () => {
    const r = go('plain', ['--case', 'one'])
    const p = promptOf(r.f, 'src_put.ts')
    expect(p).toContain('OLD CHECKLIST FENCES')
    expect(p).toContain('STANDARDS MARKER second process.')
    expect(p).not.toContain('| R-1 |')
    expect(r.summary).toMatchObject({ select: false })
  })

  it('the summary has turns and cost per case and in total, and the held-out split reported apart', () => {
    const r = go('sum', ['--select'])
    const u = Object.fromEntries(r.summary.usage.map((x: { id: string }) => [x.id, x]))
    expect(u.one).toMatchObject({ turns: 7, cost_usd: 0.25 })
    expect(u.maxturns).toMatchObject({ turns: 61, cost_usd: 1.5 })
    expect(r.summary.spend).toEqual({ turns: 7 + 7 + 7 + 61, cost_usd: 0.25 * 3 + 1.5, unknown: ['junk'] }) // a lower bound: junk reported no usage
    expect(u.junk.spend_unknown).toBe(true)
    expect(u.broken.spend_unknown).toBeUndefined() // nothing was run, so nothing was spent
    expect(r.summary.split.heldOut).toMatchObject({ ids: ['wsl-mount-propagation'], cases: 1, hits: 1, incomplete: 0 })
    expect(r.summary.split.main).toMatchObject({ cases: 2, hits: 1, incomplete: 3 })
    expect(r.printed).toMatch(/held out/)
    expect(r.printed).toMatch(/turns 82/)
    expect(r.printed).toMatch(/unknown for: junk/)
  })

  it('a staging error, a max-turns exit and an unparsable review are incomplete, each with its reason; a real miss is still a miss', () => {
    const r = go('inc', [])
    const why = Object.fromEntries(r.summary.incomplete.map((x: { id: string; reason: string }) => [x.id, x.reason]))
    expect(Object.keys(why).sort()).toEqual(['broken', 'junk', 'maxturns'])
    expect(why.broken).toMatch(/staging.*git apply/)
    expect(why.maxturns).toMatch(/max-turns/)
    expect(why.junk).toMatch(/unparsable/)
    const by = Object.fromEntries(r.summary.perCase.map((x: { id: string; hit: boolean }) => [x.id, x.hit]))
    expect(by).toEqual({ one: true, miss: false, 'wsl-mount-propagation': true }) // the miss is scored; the incomplete three are not
    expect(r.summary.cases).toBe(3)
    expect(r.printed).toMatch(/INCOMPLETE +junk/)
    expect(r.printed).toMatch(/MISS +miss/)
    const rec = JSON.parse(readFileSync(join(r.dir, 'junk.json'), 'utf8'))
    expect(rec).toMatchObject({ score: null, incomplete: expect.stringMatching(/unparsable/) })
  })

  it('records what it pinned: the HEAD sha and the digests of the standards, the catalog and the prompt', () => {
    const r = go('pins', ['--select', '--case', 'one'])
    const sha = (t: string) => createHash('sha256').update(t).digest('hex')
    expect(r.summary.pins).toEqual({
      head: git(r.f.repo, 'rev-parse', 'HEAD'),
      standards_sha256: sha(STD),
      catalog_sha256: sha(CAT),
      prompt_sha256: sha(OLD_PROMPT),
    })
  })

  it('a claude that cannot be started is incomplete, never a miss', () => {
    const f = fixture('nobin')
    const out = join(T, 'nobin', 'out')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const code = main([
      'run',
      '--cases',
      f.cases,
      '--repo',
      f.repo,
      '--claude',
      join(T, 'no-such-claude'),
      '--out',
      out,
      '--prompt',
      join(T, 'old-prompt.md'),
      '--case',
      'one',
    ])
    log.mockRestore()
    expect(code).toBe(0)
    const [run] = readdirSync(out)
    const summary = JSON.parse(readFileSync(join(out, run as string, 'summary.json'), 'utf8'))
    expect(summary).toMatchObject({ cases: 0, hits: 0 })
    expect(summary.incomplete).toHaveLength(1)
  })

  it('refuses before spending anything when the standards are not at HEAD, or --select has a malformed catalog or a prompt with no checklist', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const run = (f: ReturnType<typeof fixture>, ...extra: string[]) =>
      main([
        'run',
        '--cases',
        f.cases,
        '--repo',
        f.repo,
        '--claude',
        '/bin/false',
        '--out',
        join(T, 'refused'),
        '--prompt',
        join(T, 'old-prompt.md'),
        '--case',
        'one',
        ...extra,
      ])
    expect(run(fixture('nostd', false))).toBe(2)
    expect(run(fixture('badcat', true, 'not a table\n'), '--select')).toBe(2)
    expect(run(fixture('badcat2', true, 'not a table\n'))).toBe(0) // the plain arm never reads the catalog
    writeFileSync(join(T, 'no-checklist.md'), 'REVIEW PROMPT\n')
    expect(run(fixture('nochk'), '--select', '--prompt', join(T, 'no-checklist.md'))).toBe(2)
    err.mockRestore()
  })
})
