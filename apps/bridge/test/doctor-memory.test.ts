// talos-app doctor's memory search row: warns, with the setup command, until both the memory venv and this agent's index
// exist; says nothing for a folder that is not a Talos agent.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { memorySearchCheck } from '../src/doctor-memory.ts'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
const dir = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p))
  made.push(d)
  return d
}
const touch = (root: string, rel: string) => {
  mkdirSync(join(root, rel, '..'), { recursive: true })
  writeFileSync(join(root, rel), '')
}

describe('doctor: memory search', () => {
  test('an agent from before the default (never asked for search): ok, off, with the command to add it; no warning', () => {
    const agent = dir('talos-doc-mem-agent-')
    touch(agent, 'scripts/memory/mem_index.py')
    const c = memorySearchCheck(agent, dir('talos-doc-mem-data-'))
    expect(c?.level).toBe('ok')
    expect(c?.detail).toContain('semantic search is off; to add it: bash')
  })

  test('the setup failed (no venv): a warning that names the exact command to try again', () => {
    const agent = dir('talos-doc-mem-agent-')
    touch(agent, 'scripts/memory/mem_index.py')
    touch(agent, '.index/.wanted')
    const c = memorySearchCheck(agent, dir('talos-doc-mem-data-'))
    expect(c?.level).toBe('warn')
    expect(c?.detail).toContain('grep and links only')
    expect(c?.detail).toContain(`bash ${join(agent, 'scripts', 'memory', 'setup.sh')}`)
  })

  test('venv marker and index both there: ok', () => {
    const agent = dir('talos-doc-mem-agent-')
    touch(agent, 'scripts/memory/mem_index.py')
    touch(agent, '.index/memory.db')
    const data = dir('talos-doc-mem-data-')
    touch(data, 'talos/venv/.talos-memory-ok')
    expect(memorySearchCheck(agent, data)?.level).toBe('ok')
  })
})
