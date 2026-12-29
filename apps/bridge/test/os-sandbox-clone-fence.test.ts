// R1256: a thread folder that holds the Talos code folder (the clone), or sits inside it, is refused, and the
// clone's bridge folder and the pinned bun are never writable from a session, whatever the folder. Real temp folders only.
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { osSandboxSettings, prepareOsSandbox } from '../src/guards/os-sandbox.ts'
import { cloneFenceProblem, trustedBridge } from '../src/guards/os-sandbox-folder.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (p: string) => {
  const d = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), p)))
  dirs.push(d)
  return d
}
const put = (p: string, text = '') => {
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, text)
}
/** A home, a user home, and a clone with a bun beside it, all by real path. */
function world() {
  const home = tmp('cf-home-')
  put(join(home, 'config.json'), '{}')
  const userHome = tmp('cf-user-')
  const root = tmp('cf-root-')
  const clone = join(root, 'talos-clone')
  mkdirSync(join(clone, 'apps', 'bridge', 'src'), { recursive: true })
  const bun = join(root, 'tools', 'bun')
  put(bun, '#!/bin/sh\n')
  const trusted = { bun, bridgeDir: join(clone, 'apps', 'bridge') }
  const start = (folder: string, over: { loadsProject?: boolean } = {}) =>
    prepareOsSandbox(
      { talosHome: home, userHome, claudeDir: join(userHome, '.claude'), folder, trusted, ...over },
      { ownerExcludes: () => [], write: () => {} },
    )
  return { home, userHome, root, clone, bun, trusted, start }
}
const refusal = (r: ReturnType<ReturnType<typeof world>['start']>) => ('refusal' in r ? r.refusal : null)
const CLONE_LINE = 'This folder contains the Talos code, or is inside it. Pick another folder and start again.'
const BUN_LINE = 'This folder contains the program Talos runs on, or is inside it. Pick another folder and start again.'
const WORDS = new RegExp(`^(${CLONE_LINE}|${BUN_LINE})$`.replaceAll('.', '\\.'))

describe('a folder that holds the clone, or is inside it, is refused', () => {
  test('a folder reached through a link to the clone, or to the clone parent, is refused', () => {
    const w = world()
    const other = tmp('cf-links-')
    symlinkSync(w.clone, join(other, 'to-clone'))
    symlinkSync(w.root, join(other, 'to-parent'))
    symlinkSync(join(w.clone, 'apps'), join(other, 'to-apps'))
    for (const l of ['to-clone', 'to-parent', 'to-apps']) expect(refusal(w.start(join(other, l))), l).toMatch(WORDS)
  })
  // skip: Mac only, a Mac's default disk ignores letter case and other systems' don't
  test.skipIf(process.platform !== 'darwin')('a different letter case of the clone path is refused on a Mac', () => {
    const w = world()
    expect(refusal(w.start(w.clone.toUpperCase()))).not.toBeNull()
  })
})

describe('review fixes', () => {
  describe('two buns, and a bun in a temp folder (the temp roots are passed in: they do not depend on this machine)', () => {
    const withPath = (dir: string) => {
      const was = process.env.PATH
      process.env.PATH = `${dir}:${was}`
      return () => {
        process.env.PATH = was
      }
    }
    const fakeBun = (dir: string) => {
      const p = join(dir, 'bun')
      put(p, '#!/bin/sh\n')
      chmodSync(p, 0o755)
      return realpathSync(p)
    }
    const real = realpathSync(process.execPath)
    const denyOf = (w: ReturnType<typeof world>, t: ReturnType<typeof trustedBridge>) =>
      osSandboxSettings({
        talosHome: w.home,
        userHome: w.userHome,
        folder: tmp('cf-side-'),
        platform: 'darwin',
        trusted: t,
      }).sandbox.filesystem.denyWrite
    const withFake = (f: (dir: string, fake: string) => void) => {
      const dir = tmp('cf-pathbun-')
      const undo = withPath(dir)
      try {
        f(dir, fakeBun(dir))
      } finally {
        undo()
      }
    }
    test('the PATH bun and the running bun are both fenced and denied when they differ', () => {
      const w = world()
      withFake((dir, fake) => {
        const t = trustedBridge([])
        const all = [t?.bun, ...(t?.extraBuns ?? [])]
        expect(all).toContain(fake)
        expect(all).toContain(real)
        for (const b of all) expect(denyOf(w, t)).toContain(b as string)
        expect(cloneFenceProblem(dir, t)).toBe(BUN_LINE)
        expect(cloneFenceProblem(dirname(real), t)).toBe(BUN_LINE)
      })
    })
  })
})
