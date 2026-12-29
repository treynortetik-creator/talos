// `talos-app memory set-root <name> <path>`: share one folder. Creates memory.json with only that root when there is none,
// otherwise adds or updates that one root and leaves the owner's other roots alone. A broken file is never overwritten.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cmdMemory } from '../src/memory/cli.ts'
import { tempHome } from './helpers.ts'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p))
  made.push(d)
  return d
}
const io = () => {
  const lines: string[] = []
  return { lines, io: { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) } }
}
const agentWith = (...dirs: string[]) => {
  const agent = realpathSync(tmp('talos-set-root-agent-'))
  for (const d of dirs) mkdirSync(join(agent, d), { recursive: true })
  return agent
}
const cfgFile = (agent: string, roots: unknown[]) => ({
  version: 1,
  enabled: true,
  agent_dir: agent,
  roots,
  max_file_kb: 512,
})
const root = (id: string, path: string) => ({ id, label: id, path, include: ['**/*.md'], exclude: ['x/**'] })
const memoryJson = (home: string) => join(home, 'memory.json')

describe('memory set-root', () => {
  test('(e) a path outside the agent folder, absolute or ../x: exit 1, nothing written', async () => {
    const home = tempHome()
    made.push(home)
    const agent = agentWith('memory')
    const outside = realpathSync(tmp('talos-set-root-outside-'))
    mkdirSync(join(agent, '..', 'x'), { recursive: true })
    try {
      for (const p of [outside, '../x']) {
        const o = io()
        expect(await cmdMemory({ home } as never, ['set-root', 'bad', p, '--agent-dir', agent], o.io)).toBe(1)
        expect(o.lines.join('\n')).toContain('inside the agent folder')
        expect(() => statSync(memoryJson(home))).toThrow()
      }
    } finally {
      rmSync(join(agent, '..', 'x'), { recursive: true, force: true })
    }
  })
})

test('repair by label preserves the root filters, other roots and disabled state', async () => {
  const home = tempHome()
  made.push(home)
  const agent = agentWith('after', 'wiki')
  const notes = { ...root('notes', 'before'), label: 'My notes' }
  const wiki = root('wiki', 'wiki')
  const config = { ...cfgFile(agent, [notes, wiki]), enabled: false, max_file_kb: 128 }
  writeFileSync(memoryJson(home), JSON.stringify(config))
  expect(await cmdMemory({ home } as never, ['set-root', 'My notes', 'after'], io().io)).toBe(0)
  expect(JSON.parse(readFileSync(memoryJson(home), 'utf8'))).toEqual({
    ...config,
    roots: [{ ...notes, path: 'after' }, wiki],
  })
})

test('set-root leaves invalid configurations and failed repairs untouched', async () => {
  const home = tempHome()
  made.push(home)
  const agent = agentWith('after', '.git')
  writeFileSync(join(agent, 'file'), 'text')
  const notes = root('notes', 'before')
  for (const [roots, path] of [
    [[notes, root('wiki', 'missing')], 'after'],
    [[{ ...notes, include: 'invalid' }], 'after'],
    [[root('notes', 'file')], 'after'],
    [[root('notes', '../missing')], 'after'],
    [[notes], 'missing'],
    [[notes], '.git'],
  ] as const) {
    const body = JSON.stringify(cfgFile(agent, [...roots]))
    writeFileSync(memoryJson(home), body)
    expect(await cmdMemory({ home } as never, ['set-root', 'notes', path], io().io)).toBe(1)
    expect(readFileSync(memoryJson(home), 'utf8')).toBe(body)
  }
})
