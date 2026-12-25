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
  test('the setup failed (no venv): a warning that names the exact command to try again', () => {
    const agent = dir('talos-doc-mem-agent-')
    touch(agent, 'scripts/memory/mem_index.py')
    touch(agent, '.index/.wanted')
    const c = memorySearchCheck(agent, dir('talos-doc-mem-data-'))
    expect(c?.level).toBe('warn')
    expect(c?.detail).toContain('grep and links only')
    expect(c?.detail).toContain(`bash ${join(agent, 'scripts', 'memory', 'setup.sh')}`)
  })
})
