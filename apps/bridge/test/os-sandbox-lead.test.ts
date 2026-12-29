// A lead folder as the real `lead init --sandbox` makes it must start with the extra lock on, and a hook edited by one byte must not.
// The lead's hook scripts pass only as regular files directly in <folder>/.claude/hooks that are byte for byte the kit's templates in the
// recorded clone (<clone>/kit/templates/lead). The home, the user home and the folder are throwaway folders in the test temp tree.

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import { paths } from '../src/config.ts'
import { launchDefaults } from '../src/guards/main-launch.ts'
import { prepareOsSandbox } from '../src/guards/os-sandbox.ts'
import { folderKitProblem } from '../src/guards/os-sandbox-folder.ts'
import { cmdLead } from '../src/lead/cli.ts'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (p: string) => {
  const d = mkdtempSync(join(realpathSync(tmpdir()), p))
  made.push(d)
  return d
}
const BRIDGE = resolve(import.meta.dir, '..')
const TRUSTED = { bun: process.execPath, bridgeDir: BRIDGE }

/** The real lead init (--sandbox) into a throwaway Talos home, user home and folder; then the extra lock turned on. */
function leadFolder(parent = 'leads') {
  const talosHome = tmp('tsl-home-')
  const agentDir = tmp('tsl-agent-')
  writeFileSync(join(agentDir, '.talos-version'), '1')
  const userHome = tmp('tsl-user-')
  const dir = join(userHome, parent, 'trip')
  const claudeDir = join(userHome, '.claude')
  const cfg = {
    ...defaultConfig,
    threads: [
      ...(defaultConfig as { threads: unknown[] }).threads,
      {
        id: 'trip',
        name: 'Trip',
        kind: 'agent',
        order: 9,
        notify: 'all',
        archived: false,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
  }
  writeFileSync(paths(talosHome).configJson, JSON.stringify(cfg))
  const lines: string[] = []
  const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(`ERR ${l}`), isTerminal: true }
  const code = cmdLead(
    { home: talosHome } as never,
    ['init', 'trip', '--folder', dir, '--agent-dir', agentDir, '--sandbox'],
    io,
    {
      home: userHome,
      claudeDir,
      pathDirs: [],
    },
  )
  expect(code, lines.join('\n')).toBe(0)
  writeFileSync(paths(talosHome).configJson, JSON.stringify({ ...cfg, os_sandbox: true }))
  const start = (trusted: typeof TRUSTED | null = TRUSTED) =>
    prepareOsSandbox(
      { talosHome, userHome, folder: dir, claudeDir, trusted, writableRoots: [] },
      { ownerExcludes: () => [], write: () => {} },
    )
  return { talosHome, userHome, dir, claudeDir, start }
}
const refusal = (r: ReturnType<ReturnType<typeof leadFolder>['start']>) => ('refusal' in r ? r.refusal : null)

describe('a lead folder made by `lead init --sandbox`, with the extra lock on', () => {
  test('a hook that is a link, or a hard-linked copy elsewhere, is not the template file in place', () => {
    const w = leadFolder()
    const hook = join(w.dir, '.claude', 'hooks', 'turn-start.sh')
    const body = readFileSync(hook)
    rmSync(hook)
    const elsewhere = join(tmp('tsl-else-'), 'turn-start.sh')
    writeFileSync(elsewhere, body)
    symlinkSync(elsewhere, hook)
    expect(refusal(w.start())).not.toBeNull()
    rmSync(hook)
    writeFileSync(hook, body)
    linkSync(hook, join(tmp('tsl-else-'), 'twin'))
    expect(refusal(w.start())).toContain('has another name')
  })
})

// A folder whose path has a space in it ("My Agent"): the folder variable is replaced inside one word, so the path stays one word.
describe('a lead folder with a space in its path', () => {
  const spaced = () => {
    const w = leadFolder('My Agent')
    expect(w.dir).toContain(' ')
    return w
  }

  test('starts with the extra lock on, and needs no hooks link for its own .claude/hooks', () => {
    const w = spaced()
    expect(refusal(w.start())).toBeNull()
    expect(folderKitProblem(w.dir)).toBeNull()
  })
})

// the Talos homes of these tests sit in a temp folder: no folder besides the session's counts as one a session can write
beforeAll(() => {
  launchDefaults.writableRoots = []
})
afterAll(() => {
  launchDefaults.writableRoots = undefined
})
