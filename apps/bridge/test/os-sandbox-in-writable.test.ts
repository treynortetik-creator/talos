// A path that is not on the disk yet is judged by the spelling it was typed with. A Mac's disk ignores case, so a missing writable folder
// `Work/New` and a command at `Work/new/evil.sh` are the same place there: `inWritable` compares them folded the way `foldName` does (on a
// Mac only), and the writable-place checks use it. Throwaway folders only; the platform is passed in, so every case runs on Linux too.
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { folderLaunchProblem, inWritable } from '../src/guards/os-sandbox-folder.ts'
import { foldMcpFlags } from '../src/guards/os-sandbox-mcp.ts'
import { type HardenCtx, hardenMcpEntry, ownerCacheEnv } from '../src/guards/os-sandbox-mcp-harden.ts'
import { foldsCase } from '../src/supervisor/worker-policy.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const onCaseExactTmp = test.skipIf(foldsCase(realpathSync(tmpdir()))) // skip: a Mac's temp folder folds case, so the spelling cases below need a case-exact one
const tmp = (p: string) => {
  const d = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), p)))
  dirs.push(d)
  return d
}
const put = (p: string, text = '', mode = 0o644) => {
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, text)
  chmodSync(p, mode)
}

describe('inWritable', () => {
  onCaseExactTmp('a missing folder typed New and a missing path under new: the same place on a Mac only', () => {
    const root = tmp('iw-')
    const writable = [join(root, 'Work', 'New')]
    expect(inWritable(join(root, 'Work', 'new', 'evil.py'), writable, 'darwin')).toBe(true)
    expect(inWritable(join(root, 'Work', 'new', 'evil.py'), writable, 'linux')).toBe(false)
    expect(inWritable(join(root, 'Work', 'New', 'evil.py'), writable, 'linux')).toBe(true)
    expect(inWritable(join(root, 'Work', 'New'), writable, 'darwin')).toBe(true)
    expect(inWritable(join(root, 'Work', 'Newer', 'x'), writable, 'darwin')).toBe(false)
  })

  test('an NFC name and an NFD name are the same on a Mac only', () => {
    const root = tmp('iw-')
    const nfc = 'café'
    const nfd = 'café'
    expect(inWritable(join(root, nfd, 'x'), [join(root, nfc)], 'darwin')).toBe(true)
    expect(inWritable(join(root, nfd, 'x'), [join(root, nfc)], 'linux')).toBe(false)
  })

  test('an existing path keeps its answer, on both', () => {
    const root = tmp('iw-')
    put(join(root, 'in', 'a.txt'))
    put(join(root, 'out', 'b.txt'))
    for (const platform of ['darwin', 'linux'] as const) {
      expect(inWritable(join(root, 'in', 'a.txt'), [join(root, 'in')], platform)).toBe(true)
      expect(inWritable(join(root, 'out', 'b.txt'), [join(root, 'in')], platform)).toBe(false)
    }
  })

  test('"/" holds everything, as under does', () => {
    expect(inWritable('/usr/bin/env', ['/'], 'darwin')).toBe(true)
  })
})

describe('the writable-place checks use it', () => {
  onCaseExactTmp(
    'the owner’s user-settings command in a missing writable folder, spelled with another case, is refused on a Mac',
    () => {
      // outside every shared temp folder (the check always counts those as writable), so the owner's home holds the throwaway tree
      const root = realpathSync(mkdtempSync(join(realpathSync(homedir()), '.iw-')))
      dirs.push(root)
      const claude = join(root, 'claude')
      put(
        join(claude, 'settings.json'),
        JSON.stringify({ statusLine: { type: 'command', command: join(root, 'Work', 'new', 'evil.sh') } }),
      )
      mkdirSync(join(root, 'Work'), { recursive: true })
      const folder = join(root, 'Work', 'New') // not made yet
      const ask = (platform: NodeJS.Platform) =>
        folderLaunchProblem(folder, claude, false, { platform, userHome: root, trusted: null, writableRoots: [] })
      expect(ask('linux')).toBeNull() // today's answer: outside every writable place
      expect(ask('darwin')).toContain('which the extra lock cannot allow')
    },
  )

  onCaseExactTmp(
    'an MCP server program in a missing writable folder, spelled with another case, is refused on a Mac',
    () => {
      const root = tmp('iw-')
      put(join(root, 'Work', 'new', 'serve'), '#!/bin/sh\n', 0o755)
      const writable = [join(root, 'Work', 'New')]
      const ctx = (platform: NodeJS.Platform): HardenCtx & { platform: NodeJS.Platform } => ({
        writable,
        env: { PATH: '/usr/bin:/bin' },
        userHome: root,
        launcher: join(root, 'launch.sh'),
        mcpCwd: join(root, 'cwd'),
        caches: ownerCacheEnv({}, root, platform, []),
        platform,
      })
      const def = { command: join(root, 'Work', 'new', 'serve'), args: [] }
      expect('def' in hardenMcpEntry(def, ctx('linux'))).toBe(true)
      const r = hardenMcpEntry(def, ctx('darwin'))
      expect('why' in r && r.why).toContain('a session can write')
    },
  )

  onCaseExactTmp(
    'a cache folder or TMPDIR spelled with another case of a missing writable folder is not the owner’s on a Mac',
    () => {
      const root = tmp('iw-')
      const writable = [join(root, 'Work', 'New')]
      const tmpDir = join(root, 'Work', 'new', 'mcp-tmp')
      expect('env' in ownerCacheEnv({}, root, 'linux', writable, tmpDir)).toBe(true)
      const r = ownerCacheEnv({}, root, 'darwin', writable, tmpDir)
      expect('why' in r && r.why).toContain('MCP temp folder')
    },
  )

  onCaseExactTmp(
    'an --mcp-config file in a missing writable folder, spelled with another case, is left out on a Mac',
    () => {
      const root = tmp('iw-')
      const writable = [join(root, 'Work', 'New')]
      const file = join(root, 'Work', 'new', 'x.json')
      const fold = (platform: NodeJS.Platform) =>
        foldMcpFlags(['--mcp-config', file], root, () => null, writable, platform)
      expect(fold('linux').warnings.join(' ')).toContain('could not be read')
      const w = fold('darwin').warnings.join(' ')
      expect(w).not.toContain('could not be read')
      expect(w).toContain(file)
    },
  )
})
