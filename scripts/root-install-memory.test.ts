// The root ./install.sh and a new owner's memory: a NEW agent gets semantic memory search and its reranker by default, and the phone's
// memory browser with no questions; an agent that already exists is never changed by those defaults. The choices are made by functions of
// scripts/install-memory.sh, asked directly here; one whole install and one whole dry run show they are wired in.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { piece, run, sandbox } from './root-install-harness.ts'

const ON = { TALOS_INSTALL_MEMSEARCH_DEFAULT: 'on' }
const memoryJson = (home: string) => join(home, '.config', 'talos', 'app', 'memory.json')

const NEW = { ALREADY: '0', UNFINISHED: '0', NO_MEMSEARCH: '0', NO_RERANKER: '0', DRY: '0', APPLY: '1', CHRONOS: '0' }
/** One function of install-memory.sh; `args` are the flags the owner gave for the kit. */
const step = (body: string, args: string[] = [], env: Record<string, string> = {}) =>
  piece('install-memory.sh', `KIT_ARGS=("$@"); KARGS=("$@"); ${body}`, { ...NEW, ...env }, { args })

describe('install-memory.sh: what a new agent gets', () => {
  it.each<[string, string[], Record<string, string>, string]>([
    ['by default', [], {}, '--with-memory-search --reranker-auto'],
    ['search asked for by name: once', ['--with-memory-search'], {}, '--with-memory-search --reranker-auto'],
    ['the reranker asked for by name', ['--with-reranker'], {}, '--with-reranker --with-memory-search'],
    ['--no-reranker', [], { NO_RERANKER: '1' }, '--with-memory-search'],
    ['--no-memory-search: no reranker either', [], { NO_MEMSEARCH: '1' }, ''],
    ['where nothing may be downloaded', [], { TALOS_INSTALL_MEMSEARCH_DEFAULT: 'off' }, ''],
    ['an agent that is there already', [], { ALREADY: '1' }, ''],
  ])('%s', (_name, args, env, want) => {
    expect(step(`memsearch_flags_ok; memsearch_default; echo "\${KARGS[*]-}"`, args, env).out.trim()).toBe(want)
  })

  it('a flag and its opposite are refused', () => {
    for (const [flag, no] of [
      ['--with-memory-search', 'NO_MEMSEARCH'],
      ['--with-reranker', 'NO_RERANKER'],
    ] as const) {
      const r = step('memsearch_flags_ok', [flag], { [no]: '1' })
      expect(r.code).toBe(2)
      expect(r.out).toContain('contradict')
    }
  })
})

describe('install-memory.sh: memory search for a carried kit 1.x folder never fails the carry', () => {
  /** An agent folder whose setup.sh and fetch-reranker.sh log their arguments and exit with these codes. */
  function agent(setup = 0, reranker = 0) {
    const dir = mkdtempSync(join(tmpdir(), 'talos-carry-memory-'))
    const log = join(dir, 'calls.log')
    mkdirSync(join(dir, 'scripts', 'memory'), { recursive: true })
    for (const [name, code] of Object.entries({ setup, 'fetch-reranker': reranker }))
      writeFileSync(join(dir, 'scripts', 'memory', `${name}.sh`), `echo "${name} $*" >> "${log}"; exit ${code}\n`)
    const go = (args: string[] = [], env: Record<string, string> = {}) =>
      step('carry_memsearch_step', args, { AGENT_DIR: dir, ...env })
    const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [])
    const wanted = (name = '.wanted') => existsSync(join(dir, '.index', name)) // what the doctor warns about
    return { dir, go, calls, wanted }
  }
  const SETUP = (dir: string, extra = ' --no-job', model = 'auto') =>
    `setup --agent-dir ${dir} --embed-model ${model}${extra}`

  it('search and reranker are set up, the memory gate on the reranker; on a small computer (3) nothing stays wanted', () => {
    const a = agent(0, 3)
    const r = a.go()
    expect(r.code, r.out).toBe(0)
    expect(a.calls()).toEqual([SETUP(a.dir), 'fetch-reranker --if-enough-memory'])
    expect([a.wanted(), a.wanted('.rerank-wanted')]).toEqual([true, false])
  })

  it('a job only with Chronos and without --no-jobs; the model asked for reaches setup.sh; a search asked for wins over the default being off', () => {
    const a = agent()
    a.go([], { CHRONOS: '1' })
    a.go(['--no-jobs'], { CHRONOS: '1' })
    a.go(['--with-memory-search', '--embed-model', 'small'], { TALOS_INSTALL_MEMSEARCH_DEFAULT: 'off' })
    expect(a.calls().filter((c) => c.startsWith('setup'))).toEqual([
      SETUP(a.dir, ''),
      SETUP(a.dir),
      SETUP(a.dir, ' --no-job', 'small'),
    ])
  })

  it.each([
    [3, 'brew install uv && bash '],
    [1, 'Semantic search was NOT enabled (setup.sh exited 1)'],
  ])('setup.sh exits %i: says what to run later, skips the reranker, stays wanted for the doctor', (code, says) => {
    const a = agent(code)
    const r = a.go()
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain(says)
    expect(r.out).toContain(`bash ${a.dir}/scripts/memory/setup.sh`)
    expect(a.calls()).toEqual([SETUP(a.dir)])
    expect(a.wanted()).toBe(true)
  })

  it('a reranker asked for by name is fetched without the memory gate, even when search failed', () => {
    const a = agent(1, 1)
    const r = a.go(['--with-reranker'])
    expect(r.code, r.out).toBe(0)
    expect(a.calls()).toEqual([SETUP(a.dir), 'fetch-reranker'])
    expect(r.out).toContain('the reranker model was not downloaded; search works without it')
  })

  it('--no-memory-search runs nothing, and says how to add it later', () => {
    const a = agent()
    expect(a.go([], { NO_MEMSEARCH: '1' }).out).toContain('off (--no-memory-search). Add it later: bash ')
    expect([a.calls(), a.wanted()]).toEqual([[], false])
  })

  // skip: root writes into any folder
  it.skipIf(process.getuid?.() === 0)('an .index that cannot be written is one line, not a failure', () => {
    const a = agent()
    mkdirSync(join(a.dir, '.index'), { mode: 0o500 })
    const r = a.go()
    chmodSync(join(a.dir, '.index'), 0o700)
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('is not writable')
  })
})

describe('root install.sh: memory for a new agent', () => {
  it("the plan carries search, the reranker and the memory browser, and the kit's own dry run picks a model", () => {
    const sb = sandbox()
    const r = run(sb, ['--dry-run', '--no-app'], ON)
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain(`kit/install.sh --agent-dir ${sb.agent} --no-chronos --with-memory-search --reranker-auto`)
    expect(r.out).toContain('talos-app memory init --defaults)')
    expect(r.out).toMatch(/\(auto: (\d+ GiB of memory here|this computer's memory could not be read)/)
  })

  it('a real install writes the memory browser for memory/ and wiki/; a rerun over the agent changes neither', () => {
    const sb = sandbox()
    const first = run(sb, ['--no-app', '--yes'])
    expect(first.code, first.out).toBe(0)
    const before = readFileSync(memoryJson(sb.home), 'utf8')
    const cfg = JSON.parse(before)
    expect(cfg.agent_dir).toBe(realpathSync(sb.agent))
    expect(cfg.roots.map((x: { path: string }) => x.path)).toEqual(['memory', 'wiki'])
    // the agent exists now: neither default touches it, even with the search default on
    const again = run(sb, ['--no-app', '--yes'], ON)
    expect(again.code, again.out).toBe(0)
    expect(again.out).not.toContain('--with-memory-search')
    expect(again.out).not.toContain('memory browser')
    expect(readFileSync(memoryJson(sb.home), 'utf8')).toBe(before)
    expect(existsSync(join(sb.agent, '.index'))).toBe(false)
  }, 180_000)
})
