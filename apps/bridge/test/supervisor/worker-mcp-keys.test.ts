// Claude Code files a folder's local-scope servers, approvals and disabled servers under the CANONICAL git root (a worktree resolves to the main
// checkout's root). The thread's server list (the catalog, approvals, disabledMcpServers) finds them there too, lock on or off.
import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { mcpCatalog, projectApproved, visibleMcpNames } from '../../src/supervisor/worker-mcp.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const put = (p: string, text: string) => {
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, text)
}

/** A repository, a folder inside it, a worktree of it, and the owner's config with everything filed under the repository's root. */
function tree() {
  const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'tmk-')))
  dirs.push(root)
  const repo = join(root, 'repo')
  const sub = join(repo, 'sub')
  const wt = join(root, 'wt')
  mkdirSync(join(repo, '.git', 'worktrees', 'wt'), { recursive: true })
  mkdirSync(sub, { recursive: true })
  put(join(repo, '.git', 'worktrees', 'wt', 'commondir'), '../..\n')
  put(join(wt, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'wt')}\n`)
  const home = join(root, 'home')
  const claudeDir = join(home, '.claude')
  mkdirSync(claudeDir, { recursive: true })
  put(
    join(home, '.claude.json'),
    JSON.stringify({
      mcpServers: { shared: { command: 'shared-mcp' }, off: { command: 'off-mcp' } },
      projects: {
        [repo]: {
          mcpServers: { repolocal: { command: 'repo-mcp' } },
          enabledMcpjsonServers: ['approved'],
          disabledMcpServers: ['off'],
        },
      },
    }),
  )
  for (const d of [sub, wt])
    put(
      join(d, '.mcp.json'),
      JSON.stringify({ mcpServers: { approved: { command: 'a-mcp' }, other: { command: 'o-mcp' } } }),
    )
  return { sub, wt, home, claudeDir }
}

test('a thread in a folder inside the repository finds a local server saved under the repository root', () => {
  const t = tree()
  expect(mcpCatalog(t.sub, t.home, t.claudeDir).has('repolocal')).toBe(true)
  expect(projectApproved('approved', t.sub, t.home, t.claudeDir)).toBe(true)
  expect(projectApproved('other', t.sub, t.home, t.claudeDir)).toBe(false)
  const names = visibleMcpNames(t.sub, t.home, t.claudeDir)
  expect(names).toContain('repolocal')
  expect(names).not.toContain('off')
})

test('a thread in a worktree finds them under the main checkout’s root', () => {
  const t = tree()
  expect(mcpCatalog(t.wt, t.home, t.claudeDir).has('repolocal')).toBe(true)
  expect(projectApproved('approved', t.wt, t.home, t.claudeDir)).toBe(true)
  const names = visibleMcpNames(t.wt, t.home, t.claudeDir)
  expect(names).toContain('repolocal')
  expect(names).not.toContain('off')
  expect(names).toContain('shared')
})

test('a .git pointer that cannot be followed adds no key (the list is made as before)', () => {
  const t = tree()
  put(join(t.wt, '.git'), 'gitdir: /nowhere/at/all\n')
  expect(mcpCatalog(t.wt, t.home, t.claudeDir).has('repolocal')).toBe(false)
  expect(mcpCatalog(t.wt, t.home, t.claudeDir).has('shared')).toBe(true)
})
