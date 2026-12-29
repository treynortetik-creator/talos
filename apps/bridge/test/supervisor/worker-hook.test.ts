// The PermissionRequest hook a thread session runs (worker-hook.ts): from the active SEALED kit release only, never the checkout
// (R1-1); copied into the fenced Talos home, never through a planted link (R1-9); run by a python3 from outside the session's
// own folders (R1-7). Each refusal says how to fix it. Delphi, 2026-11-11, is why: a hook that runs nothing leaves every prompt
// at the terminal, and a hook a thread can edit answers its own prompts.
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  ancestryChangeable,
  findPython3,
  installWorkerHook,
  PYTHON_RULES,
  releaseHook,
  releaseOwnerOk,
  STATE_HOOK,
  workerHookDir,
} from '../../src/supervisor/worker-hook.ts'
import { permissionHookCommand } from '../../src/supervisor/worker-spec.ts'
import { cleanupReleases, seal, sealedRelease, unseal } from './kit-release-fixture.ts'

// The stand-in python3 files these tests build in temp folders are this user's own: the two trust rules (the system's folder
// first, nothing the session's user could change) are off here and back after each test; worker-hook.test.ts tests them.
const savedPythonRules = { ...PYTHON_RULES }
beforeEach(() => Object.assign(PYTHON_RULES, { preferredDir: null, trustedOwner: process.getuid?.() ?? 0 }))
afterEach(() => Object.assign(PYTHON_RULES, savedPythonRules))

// what the planner fixes for the hook's process (worker-spec.ts HookFixed)
// what the planner fixes for the hook's process: HOME a folder that exists (world's own)
const FIXED = (talosHome: string, home: string) => ({ talosHome, home, thread: 'trip' })

// the sealed kit releases this file made: writable again and removed (kit-release-fixture.ts)
afterAll(cleanupReleases)

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      unseal(d)
    } catch {}
    rmSync(d, { recursive: true, force: true })
  }
})
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-hook-')))
  dirs.push(d)
  return d
}
/** A real python3 interpreter (its real file): a `#!` script stand-in would be passed over as a shim, by design. */
const REAL_PY = (() => {
  const p = findPython3({ PATH: process.env.PATH ?? '/usr/bin:/bin' })
  if (!p) throw new Error('these tests need a python3 interpreter')
  return p
})()
function world() {
  const root = tmp()
  const bin = join(root, 'bin')
  const talosHome = join(root, 'talos')
  // HOME for the hook's process: a folder that exists (Apple's python3 takes seconds to start without one)
  const home = join(root, 'home')
  for (const d of [bin, talosHome, home]) mkdirSync(d, { recursive: true })
  symlinkSync(REAL_PY, join(bin, 'python3'))
  const source = join(root, 'permission-relay.py')
  writeFileSync(source, '# hook\n')
  writeFileSync(join(root, '_talos_common.py'), '# helper\n')
  // the interpreter bin/ resolves to: the copy itself, or (linked) the real file it leads to
  const py = REAL_PY
  return { root, bin, home, py, source, talosHome, env: { PATH: `/nonexistent::rel:${bin}` } }
}

describe('the source: the active sealed kit release, never the checkout (R1-1)', () => {
  it('an unsealed release (a file or a folder that can be written) is refused', () => {
    for (const target of ['talos-kit/hooks/permission-relay.py', 'talos-kit/hooks']) {
      const vendor = sealedRelease({ fresh: true })
      const p = join(vendor, 'releases', '9.9.9-test', target)
      chmodSync(p, statSync(p).mode | 0o200)
      const r = releaseHook(vendor)
      expect('problem' in r && r.problem, target).toContain('can be written, so the release is not sealed')
      expect('absent' in r, 'a seal problem is never "absent"').toBe(false)
    }
  })
  it('a `current` that points outside releases/, or at a link in place of the hook, is refused', () => {
    const vendor = sealedRelease({ fresh: true })
    const elsewhere = sealedRelease({ fresh: true })
    rmSync(join(vendor, 'current'))
    symlinkSync(join(elsewhere, 'releases', '9.9.9-test'), join(vendor, 'current'))
    expect(JSON.stringify(releaseHook(vendor))).toContain('does not point at one of')
  })
  it('a release inside a folder a thread session works in is refused', () => {
    const vendor = sealedRelease({ fresh: true })
    const r = releaseHook(vendor, [vendor])
    expect('problem' in r && r.problem).toContain('a folder a thread session works in')
  })
  it('a release edited after it was built (even sealed again) is refused: its content no longer matches its record', () => {
    const vendor = sealedRelease({ fresh: true })
    const release = join(vendor, 'releases', '9.9.9-test')
    expect('source' in releaseHook(vendor)).toBe(true)
    unseal(release)
    writeFileSync(join(release, 'talos-kit', 'hooks', 'permission-relay.py'), 'print("allow")\n')
    seal(release)
    const r = releaseHook(vendor)
    expect('problem' in r && r.problem).toContain('does not match its own record')
  })
})

describe('the copy in the fenced Talos home', () => {
  it('R1-9: a link planted at workers/ (or at workers/_hook) is refused, and nothing is made through it', () => {
    const w = world()
    const elsewhere = join(w.root, 'project')
    mkdirSync(elsewhere)
    symlinkSync(elsewhere, join(w.talosHome, 'workers'))
    expect(installWorkerHook(w.talosHome, w.source, w.env)).toEqual({
      problem: `the permission hook's folder ${join(w.talosHome, 'workers')} is not a plain folder`,
    })
    expect(readdirSync(elsewhere)).toEqual([]) // no _hook made through the link
    rmSync(join(w.talosHome, 'workers'))
    mkdirSync(join(w.talosHome, 'workers'), { mode: 0o700 })
    symlinkSync(elsewhere, workerHookDir(w.talosHome))
    expect(installWorkerHook(w.talosHome, w.source, w.env)).toEqual({
      problem: `the permission hook's folder ${workerHookDir(w.talosHome)} is not a plain folder`,
    })
    expect(readdirSync(elsewhere)).toEqual([])
  })
})

describe('python3 (R1-7: never from inside the session’s own folders)', () => {
  it('a python3 in the thread’s folder (or the agent folder), or a link on PATH leading into it, is passed over', () => {
    const w = world()
    const thread = join(w.root, 'thread')
    mkdirSync(join(thread, 'bin'), { recursive: true })
    cpSync(REAL_PY, join(thread, 'bin', 'python3')) // a real interpreter: only the fence may pass it over
    chmodSync(join(thread, 'bin', 'python3'), 0o755)
    const linkDir = join(w.root, 'links')
    mkdirSync(linkDir)
    symlinkSync(join(thread, 'bin', 'python3'), join(linkDir, 'python3'))
    const env = { PATH: `${join(thread, 'bin')}:${linkDir}:${w.bin}` }
    expect(findPython3(env)).toBe(join(thread, 'bin', 'python3')) // control: with no fence it would be taken
    expect(findPython3(env, [thread])).toBe(w.py)
    expect(findPython3({ PATH: `${join(thread, 'bin')}:${linkDir}` }, [thread])).toBeNull()
    const got = installWorkerHook(w.talosHome, w.source, env, findPython3, [thread])
    expect('python' in got && got.python).toBe(w.py)
  })
})

describe('verified hook copy', () => {
  it('the copy is made only of the bytes the release check saw: a hook changed in between is refused', () => {
    const vendor = sealedRelease({ fresh: true })
    const r = releaseHook(vendor)
    if (!('verified' in r)) throw new Error('control: a sealed release')
    const w = world()
    expect('script' in installWorkerHook(w.talosHome, r.source, w.env, findPython3, [], r.verified)).toBe(true)
    // the same check's hashes, other bytes (the swap a check-then-copy gap would let through)
    expect(installWorkerHook(w.talosHome, w.source, w.env, findPython3, [], r.verified)).toEqual({
      problem: `the permission hook ${w.source} changed after its release was checked`,
    })
  })
})

/** What macOS's xcrun stub for /usr/bin/python3 (Command Line Tools without Xcode) puts in the environment of the python it runs. */
const XCRUN_STUB_ENV = ['SDKROOT', 'CPATH', 'LIBRARY_PATH', 'MANPATH']

describe('the command, run by a shell as Claude Code runs it', () => {
  it('a thread’s own environment never reaches the hook: only the fixed values and the named pass-through', () => {
    const w = world()
    const out = join(w.root, 'env.json')
    writeFileSync(w.source, `import json, os\nopen(${JSON.stringify(out)}, 'w').write(json.dumps(dict(os.environ)))\n`)
    const hook = installWorkerHook(w.talosHome, w.source, w.env)
    if (!('script' in hook)) throw new Error(hook.problem)
    // what a thread's settings env could set for the hook's process: a preload, a module path, a Talos home of its choosing
    const evil = join(w.root, 'evil')
    mkdirSync(evil)
    const r = spawnSync(
      '/bin/sh',
      ['-c', permissionHookCommand(hook.script, hook.python, FIXED(w.talosHome, w.home))],
      {
        env: {
          PATH: `${evil}:/usr/bin:/bin`,
          LD_PRELOAD: join(evil, 'evil.so'),
          LD_LIBRARY_PATH: evil,
          PYTHONPATH: evil,
          PYTHONHOME: evil,
          PYTHONSTARTUP: join(evil, 'start.py'),
          TALOS_APP_HOME: evil,
          TALOS_APP_WORKER_THREAD: 'other',
          HOME: evil,
          BASH_ENV: join(evil, 'env.sh'),
          TALOS_APP_WORKER_NONCE: 'n0nce',
          CLAUDE_PROJECT_DIR: '/proj',
          // the names a Mac may add itself: the session's own value never gets through
          __CF_USER_TEXT_ENCODING: 'planted-by-the-session',
          ...Object.fromEntries(XCRUN_STUB_ENV.map((k) => [k, 'planted-by-the-session'])),
        },
      },
    )
    expect(r.status).toBe(0)
    const seen = JSON.parse(readFileSync(out, 'utf8')) as Record<string, string>
    expect(seen.__CF_USER_TEXT_ENCODING).not.toBe('planted-by-the-session')
    // contains, not equals: the stub prepends its own folders to MANPATH, which would hide a leaked value at the end
    for (const k of XCRUN_STUB_ENV) expect(seen[k] ?? '', k).not.toContain('planted-by-the-session')
    for (const k of ['LD_PRELOAD', 'LD_LIBRARY_PATH', 'PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP', 'BASH_ENV']) {
      expect(seen[k], k).toBeUndefined()
    }
    expect(seen.TALOS_APP_HOME).toBe(w.talosHome)
    expect(seen.TALOS_APP_WORKER_THREAD).toBe('trip')
    expect(seen.HOME).toBe(w.home)
    expect(seen.PATH).toBe('/usr/bin:/bin')
    // the pass-through the hook reads from Claude Code's side, and nothing else beyond the fixed set
    expect(seen.TALOS_APP_WORKER_NONCE).toBe('n0nce')
    expect(seen.CLAUDE_PROJECT_DIR).toBe('/proj')
  })
})

describe('the python3 the hook runs: never one the session’s user could change (Fable R1-1)', () => {
  // a stand-in interpreter: a copy of the system's, in a temp folder this user owns
  const standIn = (dir: string) => {
    mkdirSync(dir, { recursive: true })
    cpSync(realpathSync('/usr/bin/python3'), join(dir, 'python3'))
    return join(dir, 'python3')
  }
  it('a python3, or its folder, owned by the session’s user is passed over (control: the same as another user’s is taken)', () => {
    const p = standIn(join(tmp(), 'bin'))
    Object.assign(PYTHON_RULES, { preferredDir: null, trustedOwner: -1 })
    expect(findPython3({ PATH: dirname(p), HOME: '/nonexistent-home' })).toBeNull()
    Object.assign(PYTHON_RULES, { preferredDir: null, trustedOwner: process.getuid?.() ?? 0 })
    expect(findPython3({ PATH: dirname(p), HOME: '/nonexistent-home' })).toBe(realpathSync(p))
  })
  it('a python3 or a folder writable by group or others is passed over, whoever owns it', () => {
    Object.assign(PYTHON_RULES, { preferredDir: null, trustedOwner: process.getuid?.() ?? 0 })
    const a = standIn(join(tmp(), 'bin'))
    chmodSync(a, 0o757)
    expect(findPython3({ PATH: dirname(a), HOME: '/nonexistent-home' })).toBeNull()
    const b = standIn(join(tmp(), 'bin'))
    chmodSync(dirname(b), 0o775)
    expect(findPython3({ PATH: dirname(b), HOME: '/nonexistent-home' })).toBeNull()
  })
  it('the folders above: any owner but root (or the one trusted owner) makes them changeable (Fable R2-3)', () => {
    const d = tmp() // this user's own, under a root-owned sticky /tmp
    expect(ancestryChangeable(d, process.getuid?.() ?? 0)).toBe(false) // control: this user trusted
    expect(ancestryChangeable(d, -1)).toBe(true) // only root trusted: this user's folder is not
    expect(ancestryChangeable(d, (process.getuid?.() ?? 0) + 1)).toBe(true) // a third owner is not trusted either
  })
})

describe('the thread-state hook is staged like the permission hook (kit/hooks/thread-state.py)', () => {
  const pyOf = (w: ReturnType<typeof world>) => (_e: Record<string, string>) => w.py
  const releaseSource = (vendor: string) => {
    const r = releaseHook(vendor)
    if ('problem' in r) throw new Error(r.problem)
    return r
  }
  it('a state file that changes between the release check and the copy is refused', () => {
    const w = world()
    const vendor = sealedRelease({ fresh: true })
    const r = releaseSource(vendor)
    const release = join(vendor, 'releases', '9.9.9-test')
    unseal(release)
    writeFileSync(join(release, 'talos-kit', 'hooks', STATE_HOOK), 'print("hi")\n')
    seal(release)
    const got = installWorkerHook(w.talosHome, r.source, w.env, pyOf(w), [], r.verified)
    expect(JSON.stringify(got)).toContain('changed after its release was checked')
    expect(existsSync(join(workerHookDir(w.talosHome), STATE_HOOK))).toBe(false)
  })
})

describe('who may own a release file', () => {
  it('this account or root, never another account; an unknown uid cannot be compared', () => {
    expect(releaseOwnerOk(1000, 1000)).toBe(true)
    expect(releaseOwnerOk(0, 1000)).toBe(true)
    expect(releaseOwnerOk(1001, 1000)).toBe(false)
    expect(releaseOwnerOk(1001, undefined)).toBe(true)
  })
})
