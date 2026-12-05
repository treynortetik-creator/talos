// scripts/check-fleet-setup.sh: the per-machine setup check. Each case builds a temp HOME and a temp repo, so nothing real is read.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const script = join(dirname(fileURLToPath(import.meta.url)), 'check-fleet-setup.sh')
const bash = spawnSync('sh', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout.trim()
const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

const agent = (model: string) => `---\nname: x\nmodel: ${model}\n---\nBody text.\n`
type Files = Record<string, string>

function run(opts: { home?: Files; repo?: Files; env?: Record<string, string>; noAgents?: boolean } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'fleet-setup-'))
  made.push(d)
  const home = join(d, 'home')
  const repo = join(d, 'repo')
  const base: Files = opts.noAgents
    ? {}
    : { '.claude/agents/talos-builder.md': agent('sonnet'), '.claude/agents/talos-reviewer.md': agent('opus') }
  const put = (root: string, files: Files) => {
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(dirname(join(root, p)), { recursive: true })
      writeFileSync(join(root, p), c)
    }
  }
  mkdirSync(repo, { recursive: true })
  put(home, { ...base, ...opts.home })
  put(repo, { 'CLAUDE.md': 'Read AGENTS.md.\n', ...opts.repo })
  for (const [p, c] of Object.entries(opts.home ?? {})) if (c === '') rmSync(join(home, p))
  const r = spawnSync(bash, [script, '--repo', repo], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: home, ...opts.env },
  })
  return { code: r.status, out: r.stdout, home, repo }
}
function noJqBin() {
  const bin = mkdtempSync(join(tmpdir(), 'fleet-bin-'))
  made.push(bin)
  for (const t of ['grep', 'sed', 'awk', 'cut', 'head', 'dirname', 'printf']) {
    const w = spawnSync('sh', ['-c', `command -v ${t}`], { encoding: 'utf8' }).stdout.trim()
    if (w.startsWith('/')) symlinkSync(w, join(bin, t))
  }
  return bin
}
const fails = (out: string) => out.split('\n').filter((l) => l.startsWith('FAIL:'))

describe('check-fleet-setup.sh', () => {
  it('a clean machine passes, with the context cap unset', () => {
    const r = run()
    expect(r.code).toBe(0)
    expect(fails(r.out)).toEqual([])
    expect(r.out).toContain('context cap: CLAUDE_CODE_AUTO_COMPACT_WINDOW=unset')
    expect(r.out.trim().split('\n').at(-1)).toBe('fleet-setup: PASS')
  })

  it.each([
    ['CLAUDE.md', 'repo', 'CLAUDE.md'],
    ['AGENTS.md', 'repo', 'AGENTS.md'],
    ['.claude/settings.json', 'repo', '.claude/settings.json'],
    ['.claude/settings.local.json', 'repo', '.claude/settings.local.json'],
    ['.claude/agents/x.md', 'repo', '.claude/agents/x.md'],
    ['.claude/settings.json', 'home', '.claude/settings.json'],
    ['.claude/CLAUDE.md', 'home', '.claude/CLAUDE.md'],
    ['.claude/agents/other.md', 'home', '.claude/agents/other.md'],
  ])('the word fable (any case) in %s of the %s fails with file:line', (_n, where, path) => {
    const r = run({ [where === 'repo' ? 'repo' : 'home']: { [path]: 'fine\nuse FaBLe here\n' } })
    expect(r.code).toBe(1)
    expect(fails(r.out)).toEqual([`FAIL: the word "fable" at ${where === 'repo' ? path : `~/${path}`}:2`])
    expect(r.out).not.toContain(r.home)
    expect(r.out.trim().split('\n').at(-1)).toBe('fleet-setup: FAIL (1)')
  })

  it('a file outside the list is not read', () => {
    expect(run({ repo: { 'README.md': 'fable\n' } }).code).toBe(0)
  })

  it('a missing builder or reviewer definition fails, one line each', () => {
    const r = run({ noAgents: true })
    expect(r.code).toBe(1)
    expect(fails(r.out)).toHaveLength(2)
    expect(r.out).toContain('FAIL: ~/.claude/agents/talos-builder.md is missing')
    expect(r.out).toContain('talos-reviewer.md is missing')
    expect(r.out.trim().split('\n').at(-1)).toBe('fleet-setup: FAIL (2)')
  })

  it('a builder not on sonnet fails; a reviewer not on opus fails', () => {
    const b = run({ home: { '.claude/agents/talos-builder.md': agent('opus') } })
    expect(fails(b.out)).toHaveLength(1)
    expect(b.out).toContain("talos-builder.md has model 'opus', want 'sonnet'")
    const v = run({ home: { '.claude/agents/talos-reviewer.md': agent('sonnet') } })
    expect(fails(v.out)).toHaveLength(1)
    expect(v.out).toContain("talos-reviewer.md has model 'sonnet', want 'opus'")
  })

  it('reads only the frontmatter for the model', () => {
    const body = '---\nname: x\n---\nmodel: haiku\n'
    const r = run({ home: { '.claude/agents/talos-builder.md': body } })
    expect(r.out).toContain("has model 'none', want 'sonnet'")
    const ok = run({ home: { '.claude/agents/talos-builder.md': `${agent('sonnet')}model: haiku\n` } })
    expect(ok.code).toBe(0)
  })

  it('the context cap: from the environment, else settings.json env, else unset; the model key is printed', () => {
    const settings = JSON.stringify({ model: 'opus', env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '300000' } })
    const fromSettings = run({ home: { '.claude/settings.json': settings } })
    expect(fromSettings.out).toContain('context cap: CLAUDE_CODE_AUTO_COMPACT_WINDOW=300000')
    expect(fromSettings.out).toContain('model: opus')
    const fromEnv = run({
      home: { '.claude/settings.json': settings },
      env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '123000' },
    })
    expect(fromEnv.out).toContain('context cap: CLAUDE_CODE_AUTO_COMPACT_WINDOW=123000')
    const none = run()
    expect(none.out).toContain('context cap: CLAUDE_CODE_AUTO_COMPACT_WINDOW=unset')
    expect(none.out).toContain('model: unset')
    expect(none.code).toBe(0)
  })

  it('the cap and model are read without jq too (grep fallback)', () => {
    const settings = JSON.stringify({ model: 'opus', env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '250000' } }, null, 2)
    const r = run({ home: { '.claude/settings.json': settings }, env: { PATH: noJqBin() } })
    expect(r.out).toContain('context cap: CLAUDE_CODE_AUTO_COMPACT_WINDOW=250000')
    expect(r.out).toContain('model: opus')
  })

  it.each([
    ['jq', undefined],
    ['grep fallback', 'nojq'],
  ])('%s: a one-line settings.json with a secret beside the keys prints only the two values', (_n, mode) => {
    const line =
      '{"env":{"API_TOKEN":"sk-dummy-example","CLAUDE_CODE_AUTO_COMPACT_WINDOW":"180000"},"apiKeyHelper":"sk-dummy-example","model":"opus[1m]"}'
    const r = run({ home: { '.claude/settings.json': line }, env: mode ? { PATH: noJqBin() } : {} })
    expect(r.out).not.toContain('sk-dummy-example')
    expect(r.out).toContain('context cap: CLAUDE_CODE_AUTO_COMPACT_WINDOW=180000')
    expect(r.out).toContain('model: opus[1m]')
  })

  it.each([
    ['jq', undefined],
    ['grep fallback', 'nojq'],
  ])('%s: a malformed cap or model prints unreadable, never the raw text', (_n, mode) => {
    const line = '{"env":{"CLAUDE_CODE_AUTO_COMPACT_WINDOW":"12 sk-dummy-example"},"model":"a b;sk-dummy-example"}'
    const r = run({ home: { '.claude/settings.json': line }, env: mode ? { PATH: noJqBin() } : {} })
    expect(r.out).not.toContain('sk-dummy-example')
    expect(r.out).toContain('context cap: CLAUDE_CODE_AUTO_COMPACT_WINDOW=unreadable')
    expect(r.out).toContain('model: unreadable')
  })

  it('a malformed cap from the environment prints unreadable', () => {
    const r = run({ env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1e5 sk-dummy-example' } })
    expect(r.out).not.toContain('sk-dummy-example')
    expect(r.out).toContain('CLAUDE_CODE_AUTO_COMPACT_WINDOW=unreadable')
  })
})
