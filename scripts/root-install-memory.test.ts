import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { piece } from './root-install-harness.ts'

const NEW = { ALREADY: '0', UNFINISHED: '0', NO_MEMSEARCH: '0', NO_RERANKER: '0', DRY: '0', APPLY: '1', CHRONOS: '0' }
/** One function of install-memory.sh; `args` are the flags the owner gave for the kit. */
const step = (body: string, args: string[] = [], env: Record<string, string> = {}) =>
  piece('install-memory.sh', `KIT_ARGS=("$@"); KARGS=("$@"); ${body}`, { ...NEW, ...env }, { args })

describe('install-memory.sh: memory search for a carried kit 1.x folder never fails the carry', () => {
  /** An agent folder whose setup.sh and fetch-reranker.sh exit with these codes. */
  function agent(setup = 0, reranker = 0) {
    const dir = mkdtempSync(join(tmpdir(), 'talos-carry-memory-'))
    mkdirSync(join(dir, 'scripts', 'memory'), { recursive: true })
    for (const [name, code] of Object.entries({ setup, 'fetch-reranker': reranker }))
      writeFileSync(join(dir, 'scripts', 'memory', `${name}.sh`), `exit ${code}\n`)
    const go = (args: string[] = [], env: Record<string, string> = {}) =>
      step('carry_memsearch_step', args, { AGENT_DIR: dir, ...env })
    const wanted = (name = '.wanted') => existsSync(join(dir, '.index', name)) // what the doctor warns about
    return { dir, go, wanted }
  }
  it('a low-memory Mac keeps search enabled without requiring the reranker', () => {
    const a = agent(0, 3)
    const r = a.go()
    expect(r.code, r.out).toBe(0)
    expect([a.wanted(), a.wanted('.rerank-wanted')]).toEqual([true, false])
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
