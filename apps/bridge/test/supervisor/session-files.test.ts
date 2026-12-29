// What a thread session's folders may hold besides their settings (worker/session-files.ts): no link in .claude, at .mcp.json or
// at a .env file, and no skill, command or subagent whose frontmatter carries a refused key (the shared table), read as Claude
// Code reads it. Temp folders only.
import { afterEach, describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FrontmatterUnclear, frontmatterKeys } from '../../src/worker/frontmatter-scan.ts'
import { folderChain, frontmatterProblem, linkProblem, sessionFilesProblem } from '../../src/worker/session-files.ts'

const dirs: string[] = []
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-sessfiles-')))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const md = (folder: string, rel: string, text: string) => {
  const p = join(folder, '.claude', rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, text)
}
const KIT = join(import.meta.dir, '..', '..', '..', '..', 'kit')

describe('links: nothing this check reads may lead elsewhere', () => {
  it('refuses links in session configuration and skills', () => {
    for (const name of ['.claude', '.claude/skills/x/SKILL.md', '.mcp.json', '.env.local']) {
      const dir = tmp()
      const path = join(dir, name)
      mkdirSync(join(path, '..'), { recursive: true })
      symlinkSync('/x', path)
      expect(linkProblem(dir), name).toBeTruthy()
    }
  })
})

describe('skills, commands and subagents: no hooks, allowed tools, MCP servers or permission mode of their own', () => {
  it('the one reader of all three (the Mac’s, the hook’s, this): every shared case in kit/scripts/frontmatter-cases.json', () => {
    const cases = JSON.parse(readFileSync(join(KIT, 'scripts', 'frontmatter-cases.json'), 'utf8')) as Array<{
      name: string
      text: string
      keys?: string[]
      unclear?: boolean
    }>
    for (const c of cases) {
      let got: string[] | 'unclear'
      try {
        got = frontmatterKeys(c.text)
      } catch (e) {
        if (!(e instanceof FrontmatterUnclear)) throw e
        got = 'unclear'
      }
      expect(got, c.name).toEqual(c.unclear ? 'unclear' : (c.keys as string[]))
    }
  })
  it('a FIFO, a link, or a file too big, named like a skill: refused without stalling or following', () => {
    const d = tmp()
    mkdirSync(join(d, '.claude', 'agents'), { recursive: true })
    execFileSync('mkfifo', [join(d, '.claude', 'agents', 'x.md')])
    expect(frontmatterProblem(d)).toContain('is not a plain file')
    const e = tmp()
    md(e, 'commands/big.md', `---\nname: x\n---\n${'y'.repeat(300 * 1024)}`)
    expect(frontmatterProblem(e)).toContain('is not a plain file of at most 256 KB')
  })
  it('the session check covers every folder up to the repo root', () => {
    const repo = tmp()
    mkdirSync(join(repo, '.git'))
    const sub = join(repo, 'a', 'b')
    mkdirSync(sub, { recursive: true })
    for (const key of ['hooks', 'allowed-tools', 'mcpServers', 'permissionMode']) {
      const dir = join(repo, 'a')
      md(dir, 'skills/s/SKILL.md', `---\n${key}: {}\n---\n`)
      const problem = sessionFilesProblem(folderChain(sub, [repo]))
      expect(problem).toContain(join(dir, '.claude', 'skills', 's', 'SKILL.md'))
      expect(problem).toContain(`has ${key} in its frontmatter`)
    }
  })
})
