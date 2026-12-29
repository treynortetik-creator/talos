// `talos-app memory init --defaults`: what the installers run so a new owner's phone can browse their memory with no
// questions. It shares memory/ and wiki/ when they are real folders, never replaces an owner's memory.json (even a broken
// one), never follows a link out of the agent folder, and turns the app's switch on only when the app's config exists.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cmdMemory, shareNotesOnce } from '../src/memory/cli.ts'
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
const put = (root: string, rel: string, body = `# ${rel}\n`) => {
  mkdirSync(join(root, rel, '..'), { recursive: true })
  writeFileSync(join(root, rel), body)
}
const io = () => {
  const lines: string[] = []
  return { lines, io: { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) } }
}
/** A new agent folder the way the kit leaves it: memory/ and wiki/ side by side, plus things that are not memory. */
function newAgent() {
  const agent = tmp('talos-mem-defaults-agent-')
  put(agent, 'memory/HANDOFF.md')
  put(agent, 'memory/2026-11-15.md')
  put(agent, 'wiki/README.md')
  put(agent, 'scripts/recall.py', 'print(1)\n')
  return agent
}

describe('memory init --defaults', () => {
  test("an owner's memory.json is never replaced: a working one and a broken one are left byte for byte", async () => {
    const home = tempHome()
    made.push(home)
    const agent = newAgent()
    const own = JSON.stringify({ version: 1, enabled: false, agent_dir: agent, roots: [] })
    writeFileSync(join(home, 'memory.json'), own)
    let o = io()
    expect(await cmdMemory({ home } as never, ['init', '--defaults', '--agent-dir', agent], o.io)).toBe(0)
    expect(readFileSync(join(home, 'memory.json'), 'utf8')).toBe(own)
    expect(o.lines.join('\n')).toContain('already set up; nothing changed')

    writeFileSync(join(home, 'memory.json'), '{ not json')
    o = io()
    expect(await cmdMemory({ home } as never, ['init', '--defaults', '--agent-dir', agent], o.io)).toBe(1)
    expect(readFileSync(join(home, 'memory.json'), 'utf8')).toBe('{ not json')
    expect(o.lines.join('\n')).toContain('nothing changed')
  })

  test('a wiki that is a link out of the agent folder is not shared', async () => {
    const home = tempHome()
    made.push(home)
    const agent = tmp('talos-mem-defaults-agent-')
    put(agent, 'memory/HANDOFF.md')
    const outside = tmp('talos-mem-defaults-outside-')
    put(outside, 'secret.md')
    symlinkSync(outside, join(agent, 'wiki'))
    expect(await cmdMemory({ home } as never, ['init', '--defaults', '--agent-dir', agent], io().io)).toBe(0)
    const saved = JSON.parse(readFileSync(join(home, 'memory.json'), 'utf8'))
    expect(saved.roots.map((r: { path: string }) => r.path)).toEqual(['memory'])
  })

  test('an agent set up earlier gets it once, for the screen only, and not again after the owner removed it', () => {
    const home = tempHome()
    made.push(home)
    expect(shareNotesOnce(home, newAgent())).toBe(true)
    expect(JSON.parse(readFileSync(join(home, 'memory.json'), 'utf8')).pointers).toBe(false)
    rmSync(join(home, 'memory.json'))
    expect(shareNotesOnce(home, newAgent())).toBe(false)
  })
})
