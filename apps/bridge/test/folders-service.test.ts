import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { promises as fsp, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { FOLDER_WORDING } from '@talos-app/protocol'
import { FolderService } from '../src/folders/service.ts'
import { ReadError } from '../src/v2-seams.ts'

let top: string
let home: string
let outside: string
let talosHome: string
let agentDir: string
let svc: FolderService

const dir = (...p: string[]) => mkdirSync(join(home, ...p), { recursive: true })
const names = async (path: string | null, hidden = false) =>
  (await svc.list({ path, hidden })).entries.map((e) => e.name)
const refused = async (path: string, hidden = false) => {
  const e = await svc.list({ path, hidden }).then(
    () => null,
    (x: unknown) => x,
  )
  expect(e, path).toBeInstanceOf(ReadError)
  expect((e as ReadError).message).toBe(FOLDER_WORDING.refused)
}

beforeEach(() => {
  top = realpathSync(mkdtempSync(join(tmpdir(), 'talos-folders-')))
  home = join(top, 'home')
  outside = join(top, 'outside')
  talosHome = join(home, '.config', 'talos', 'app')
  agentDir = join(home, 'agents', 'main')
  mkdirSync(home)
  mkdirSync(join(outside, 'secret-folder'), { recursive: true })
  svc = new FolderService({ home, talosHome, claudeDir: join(home, '.claude'), agentDir })
})
afterEach(() => rmSync(top, { recursive: true, force: true }))

test('a symlink is left out of the listing, even one that points at a folder inside home', async () => {
  dir('Projects')
  symlinkSync(join(home, 'Projects'), join(home, 'shortcut'))
  symlinkSync(outside, join(home, 'elsewhere'))
  expect(await names(home)).toEqual(['Projects'])
})

describe('what is refused', () => {
  const secret = [
    '.ssh',
    '.gnupg',
    '.aws',
    '.config/gh',
    '.config/talos',
    '.claude',
    '.talos-inbox',
    'Library',
    'private-agent-vault',
  ]
  for (const root of secret) {
    test(`~/${root} and anything under it is refused, and left out of its parent's listing`, async () => {
      dir(root, 'inside', 'deeper')
      dir('Projects')
      await refused(join(home, root))
      await refused(join(home, root, 'inside'))
      await refused(join(home, root, 'inside', 'deeper'))
      // the refused folder is also missing from its own parent's listing, hidden folders shown (a sibling proves the parent is read)
      const parent = join(home, dirname(root))
      mkdirSync(join(parent, 'neighbour'), { recursive: true })
      const seen = await names(parent, true)
      expect(seen).toContain('neighbour')
      expect(seen).not.toContain(root.split('/').at(-1) as string)
    })
  }

  test('the Talos home and the agent folder are refused (the agent folder is the default, not a place to browse into)', async () => {
    dir('.config', 'talos', 'app', 'media')
    dir('agents', 'main', 'sub')
    await refused(talosHome)
    await refused(join(talosHome, 'media'))
    await refused(agentDir)
    await refused(join(agentDir, 'sub'))
  })

  test('a Claude config folder that CLAUDE_CONFIG_DIR moved is refused too', async () => {
    dir('elsewhere-claude', 'projects')
    const moved = new FolderService({ home, talosHome, claudeDir: join(home, 'elsewhere-claude') })
    const e = await moved
      .list({ path: join(home, 'elsewhere-claude', 'projects'), hidden: false })
      .catch((x: unknown) => x)
    expect(e).toBeInstanceOf(ReadError)
  })

  test('paths outside home, relative paths and malformed names are refused', async () => {
    dir('Projects')
    for (const bad of [
      outside,
      'Projects',
      `${home}/Projects/../..`,
      `${home}/Projects/..`,
      `${home}/./Projects`,
      `${home}/Pro\u0000jects`,
      `${home}/Pro\njects`,
      `${home}/Pro\ud800jects`, // half a character: not valid text
    ])
      await refused(bad)
  })

  test('a symlink anywhere on the path is refused, whether it leads outside, to a refused root, or to a folder in home', async () => {
    dir('.ssh', 'keys')
    dir('Projects', 'alpha')
    symlinkSync(outside, join(home, 'to-outside'))
    symlinkSync(join(home, '.ssh'), join(home, 'to-ssh'))
    symlinkSync(join(home, 'Projects'), join(home, 'to-projects'))
    await refused(join(home, 'to-outside'))
    await refused(join(home, 'to-outside', 'secret-folder'))
    await refused(join(home, 'to-ssh'))
    await refused(join(home, 'to-ssh', 'keys'))
    await refused(join(home, 'to-projects'))
    await refused(join(home, 'to-projects', 'alpha'))
  })

  test('case does not get round a refused root (macOS is case-insensitive)', async () => {
    dir('.ssh', 'keys')
    dir('Library', 'Keychains')
    await refused(join(home, '.SSH'))
    await refused(join(home, '.Ssh', 'keys'))
    await refused(join(home, 'library', 'Keychains'))
  })
})

const real = { opendir: fsp.opendir, lstat: fsp.lstat, realpath: fsp.realpath, stat: fsp.stat }
const deps = (more: Record<string, unknown> = {}) => ({ home, talosHome, claudeDir: join(home, '.claude'), ...more })
const words = async (p: Promise<unknown>) => (await p.catch((x: unknown) => x)) as ReadError

describe('other spellings of a refused root', () => {
  test("the disk's own spelling is checked too: a path that really is a refused root is refused, whatever it was called", async () => {
    dir('Projects', 'alias')
    dir('.ssh', 'keys')
    // the lexical path looks harmless; the disk (here, a stand-in) says it is the .ssh folder
    const odd = new FolderService(
      deps({
        fs: {
          ...real,
          realpath: async (p: string) => (p.endsWith('/Projects/alias') ? join(home, '.ssh') : fsp.realpath(p)),
        },
      }),
    )
    const e = await words(odd.list({ path: join(home, 'Projects', 'alias'), hidden: false }))
    expect(e).toBeInstanceOf(ReadError)
    expect(e.message).toBe(FOLDER_WORDING.refused)
  })

  test('a folder swapped for another place while it is read gets no names (the disk is looked at again after opening)', async () => {
    dir('Projects', 'alpha', 'inner')
    let calls = 0
    const swapped = new FolderService(
      deps({
        fs: {
          ...real,
          realpath: async (p: string) => {
            if (p.endsWith('/Projects/alpha') && ++calls > 1) return join(home, '.ssh')
            return fsp.realpath(p)
          },
        },
      }),
    )
    const e = await words(swapped.list({ path: join(home, 'Projects', 'alpha'), hidden: false }))
    expect(e).toBeInstanceOf(ReadError)
    expect(e.message).toBe(FOLDER_WORDING.refused)
    expect(calls).toBeGreaterThan(1)
  })
})
