// Main's auto-memory as every worker gets it (router/worker-context.ts mainAutoMemory): Claude Code's own order of settings files,
// its folder naming (every character that is not a letter or digit becomes a dash, on the folder as it really is), and its default.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
  it('a folder name with dots and spaces is named by dashes, and a linked agent folder by where it really is', () => {
    const b = box('my agent.v2')
    const want = join(b.claude, 'projects', b.slug(b.agent), 'memory')
    expect(b.slug(b.agent)).toContain('my-agent-v2')
    expect(mainAutoMemory(b.claude, b.agent, b.home)).toMatchObject({ autoMemoryDirectory: want })
    const link = join(b.home, 'via-link')
    symlinkSync(b.agent, link)
    expect(mainAutoMemory(b.claude, link, b.home)).toMatchObject({ autoMemoryDirectory: want })
  })
  it('Main’s own folder, absolute or ~/, is used as it is', () => {
    const b = box()
    b.put('user', { autoMemoryDirectory: '/home/alex/shared/memory' })
    expect(mainAutoMemory(b.claude, b.agent, b.home)).toMatchObject({ autoMemoryDirectory: '/home/alex/shared/memory' })
    b.put('local', { autoMemoryDirectory: '~/notes/memory' })
    expect(mainAutoMemory(b.claude, b.agent, b.home)).toMatchObject({
      autoMemoryDirectory: join(b.home, 'notes/memory'),
    })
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
  it('a relative folder, or a name too long to derive: nothing told', () => {
    const b = box()
    b.put('local', { autoMemoryDirectory: 'rel/memory' })
    expect(mainAutoMemory(b.claude, b.agent, b.home)).toBeUndefined()
    const long = box('x'.repeat(220))
    expect(mainAutoMemory(long.claude, long.agent, long.home)).toBeUndefined()
  })

  it('the key in project settings is ignored, as Claude Code ignores it there; enabled is read from project', () => {
    const b = box()
    b.put('project', { autoMemoryDirectory: '/home/alex/elsewhere', autoMemoryEnabled: false })
    expect(mainAutoMemory(b.claude, b.agent, b.home)).toEqual({ autoMemoryEnabled: false })
    b.put('project', { autoMemoryDirectory: '/home/alex/elsewhere' })
    expect(mainAutoMemory(b.claude, b.agent, b.home)).toMatchObject({
      autoMemoryDirectory: join(b.claude, 'projects', b.slug(b.agent), 'memory'),
    })
  })
  it('a bare ~ is invalid and means the default folder; ~/ is expanded', () => {
    const b = box()
    b.put('local', { autoMemoryDirectory: '~' })
    expect(mainAutoMemory(b.claude, b.agent, b.home)).toMatchObject({
      autoMemoryDirectory: join(b.claude, 'projects', b.slug(b.agent), 'memory'),
    })
  })
  it('Main’s own --settings (a file or inline) outranks the local file', () => {
    const b = box()
    b.put('local', { autoMemoryEnabled: true, autoMemoryDirectory: '/home/alex/local' })
    const file = join(b.home, 'main-settings.json')
    writeFileSync(file, JSON.stringify({ autoMemoryDirectory: '/home/alex/flag' }))
    expect(mainAutoMemory(b.claude, b.agent, b.home, ['--settings', file])).toMatchObject({
      autoMemoryDirectory: '/home/alex/flag',
    })
    expect(mainAutoMemory(b.claude, b.agent, b.home, ['--settings', '{"autoMemoryEnabled":false}'])).toEqual({
      autoMemoryEnabled: false,
    })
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

describe('the default folder is named after the git repo root of Main’s folder', () => {
  const memoryOf = (b: ReturnType<typeof box>, folder: string, name = folder) =>
    join(b.claude, 'projects', b.slug(name), 'memory')
  it('the agent folder is its own repo: its own name', () => {
    const b = box()
    mkdirSync(join(b.agent, '.git'))
    expect(mainAutoMemory(b.claude, b.agent, b.home)).toMatchObject({ autoMemoryDirectory: memoryOf(b, b.agent) })
  })
  it('inside a bigger repo with no .git of its own: the repo root’s name', () => {
    const b = box()
    mkdirSync(join(b.home, '.git'))
    expect(mainAutoMemory(b.claude, b.agent, b.home)).toMatchObject({ autoMemoryDirectory: memoryOf(b, b.home) })
  })
  it('a worktree: the main checkout’s name', () => {
    const b = box()
    const main = join(b.home, 'main-checkout')
    const gitdir = join(main, '.git', 'worktrees', 'wt')
    mkdirSync(gitdir, { recursive: true })
    writeFileSync(join(gitdir, 'commondir'), '../..\n')
    writeFileSync(join(b.agent, '.git'), `gitdir: ${gitdir}\n`)
    expect(mainAutoMemory(b.claude, b.agent, b.home)).toMatchObject({ autoMemoryDirectory: memoryOf(b, main) })
  })
  it('a submodule or separate-git-dir repo (a .git file, no commondir): the folder itself', () => {
    const b = box()
    const gitdir = join(b.home, 'super', '.git', 'modules', 'sub')
    mkdirSync(gitdir, { recursive: true })
    writeFileSync(join(b.agent, '.git'), `gitdir: ${gitdir}\n`)
    expect(mainAutoMemory(b.claude, b.agent, b.home)).toMatchObject({ autoMemoryDirectory: memoryOf(b, b.agent) })
  })
  it('no git at all: the folder itself', () => {
    const b = box()
    expect(mainAutoMemory(b.claude, b.agent, b.home)).toMatchObject({ autoMemoryDirectory: memoryOf(b, b.agent) })
  })
})
