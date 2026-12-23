// Main's auto-memory as every worker gets it (router/worker-context.ts mainAutoMemory): Claude Code's own order of settings files,
// its folder naming (every character that is not a letter or digit becomes a dash, on the folder as it really is), and its default.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mainAutoMemory } from '../src/supervisor/main-auto-memory.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function box(agentName = 'agent') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-mem-')))
  dirs.push(root)
  const home = join(root, 'home')
  const claude = join(home, '.claude')
  const agent = join(home, agentName)
  mkdirSync(join(agent, '.claude'), { recursive: true })
  mkdirSync(claude, { recursive: true })
  const put = (where: 'local' | 'project' | 'user', obj: unknown) =>
    writeFileSync(
      where === 'user'
        ? join(claude, 'settings.json')
        : join(agent, '.claude', where === 'local' ? 'settings.local.json' : 'settings.json'),
      JSON.stringify(obj),
    )
  return { home, claude, agent, put, slug: (p: string) => p.replace(/[^A-Za-z0-9]/g, '-') }
}

describe('Main’s auto-memory for a worker', () => {
  it('on by default and with the key true: Claude Code’s folder for the agent folder, written out as on', () => {
    for (const set of [false, true]) {
      const b = box()
      if (set) b.put('project', { autoMemoryEnabled: true })
      expect(mainAutoMemory(b.claude, b.agent, b.home)).toEqual({
        autoMemoryEnabled: true,
        autoMemoryDirectory: join(b.claude, 'projects', b.slug(b.agent), 'memory'),
      })
    }
  })
  it('off in the kit file: off, no folder; a higher file that says on wins; the first file to set it wins over a lower one', () => {
    const b = box()
    b.put('project', { autoMemoryEnabled: false })
    expect(mainAutoMemory(b.claude, b.agent, b.home)).toEqual({ autoMemoryEnabled: false })
    b.put('local', { autoMemoryEnabled: true })
    expect(mainAutoMemory(b.claude, b.agent, b.home)).toMatchObject({ autoMemoryEnabled: true })
    // the user's file says off, the agent folder's says on: on (a folder of its own loads only the user's, so on is written out)
    const c = box()
    c.put('user', { autoMemoryEnabled: false })
    c.put('project', { autoMemoryEnabled: true })
    expect(mainAutoMemory(c.claude, c.agent, c.home)).toMatchObject({ autoMemoryEnabled: true })
    const d = box()
    d.put('user', { autoMemoryEnabled: true })
    d.put('project', { autoMemoryEnabled: false })
    expect(mainAutoMemory(d.claude, d.agent, d.home)).toEqual({ autoMemoryEnabled: false })
  })

  it('a scope Main’s --setting-sources leaves out is not read', () => {
    const b = box()
    b.put('local', { autoMemoryEnabled: false })
    b.put('user', { autoMemoryDirectory: '/home/alex/user' })
    expect(mainAutoMemory(b.claude, b.agent, b.home, ['--setting-sources=user'])).toMatchObject({
      autoMemoryEnabled: true,
      autoMemoryDirectory: '/home/alex/user',
    })
    expect(mainAutoMemory(b.claude, b.agent, b.home, ['--setting-sources=local'])).toEqual({ autoMemoryEnabled: false })
  })
})
