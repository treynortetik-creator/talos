// The land broker's seatbelt (scripts/gate/broker-test.sb, run through scripts/gate/broker-test-wrap.sh): proved with real processes
// under the real sandbox-exec, against a stand-in "real home" in a temp folder (never the real ~). macOS only: elsewhere there is no
// sandbox-exec, and the wrapper refuses to run anything (the last test).
// gate-reads: scripts/gate/broker-test.sb scripts/gate/broker-test-wrap.sh
import { spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'

const here = dirname(fileURLToPath(import.meta.url))
const WRAP = join(here, 'gate/broker-test-wrap.sh')
const mac = process.platform === 'darwin'
vi.setConfig({ testTimeout: scaled(60_000), hookTimeout: scaled(60_000) })
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** A stand-in for the owner's home, holding fake credential files in every place the profile protects. */
function standIn() {
  const T = realpathSync(mkdtempSync(join(tmpdir(), 'bsb-')))
  dirs.push(T)
  const home = join(T, 'home')
  const tmp = join(T, 'tmp')
  mkdirSync(tmp)
  const files: Record<string, string> = {
    '.ssh/id_ed25519': 'fake key',
    '.config/gh/hosts.yml': 'fake token',
    '.config/git/credentials': 'fake',
    '.gitconfig': '[credential]\n',
    '.git-credentials': 'https://fake',
    '.railway/config.json': 'fake',
    '.config/railway/config.json': 'fake',
    '.netrc': 'machine fake',
    '.npmrc': '//registry:_authToken=fake',
    'Library/Keychains/login.keychain-db': 'fake',
    '.talos-land/approve/cyclops__x': 'fake approval',
    '.config/talos/land-broker.off': '',
    '.aws/credentials': 'fake',
    '.docker/config.json': 'fake',
    '.kube/config': 'fake',
    '.gnupg/key': 'fake',
    '.config/gcloud/creds': 'fake',
    '.azure/token': 'fake',
    '.claude/.credentials.json': 'fake',
    'notes/ordinary.txt': 'not a credential',
  }
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(dirname(join(home, f)), { recursive: true })
    writeFileSync(join(home, f), c)
  }
  const list = join(T, 'private-list.txt')
  writeFileSync(list, 'fake rule\n')
  const run = (cmd: string[], extra: Record<string, string> = {}) =>
    spawnSync('bash', [WRAP, ...cmd], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: home,
        TMPDIR: tmp,
        BROKER_REAL_HOME: home,
        BROKER_PRIVATE_LIST: list,
        ...extra,
      },
    })
  return { T, home, tmp, list, files, run }
}

// skip: sandbox-exec exists on macOS only (the last test covers the machine without it)
describe.skipIf(!mac)('broker-test.sb: what a test process cannot reach', () => {
  it('cannot read any credential store under the real home (the stand-in), nor the private list; an ordinary file is readable', () => {
    const s = standIn()
    for (const f of Object.keys(s.files).filter((x) => x !== 'notes/ordinary.txt')) {
      const r = s.run(['/bin/cat', join(s.home, f)])
      expect(r.status, `${f} was readable: ${r.stdout}`).not.toBe(0)
      expect(r.stdout).toBe('')
      expect(r.stderr).toContain('Operation not permitted')
    }
    const l = s.run(['/bin/cat', s.list])
    expect(l.status).not.toBe(0)
    expect(l.stdout).toBe('')
    // control: the same stand-in folder, an ordinary file: the sandbox is not simply blocking everything
    const ok = s.run(['/bin/cat', join(s.home, 'notes/ordinary.txt')])
    expect(ok.status, ok.stderr).toBe(0)
    expect(ok.stdout).toBe('not a credential')
    // and the same file IS readable with no sandbox: the deny is the profile's
    const bare = spawnSync('/bin/cat', [join(s.home, '.ssh/id_ed25519')], { encoding: 'utf8' })
    expect(bare.stdout).toBe('fake key')
  })

  it('cannot write or plant a credential either, and cannot list the approval folder', () => {
    const s = standIn()
    const w = s.run(['/bin/sh', '-c', `echo planted > '${join(s.home, '.ssh/authorized_keys')}'`])
    expect(w.status).not.toBe(0)
    expect(existsSync(join(s.home, '.ssh/authorized_keys'))).toBe(false)
    const g = s.run(['/bin/sh', '-c', `echo '[credential]' > '${join(s.home, '.gitconfig')}'`])
    expect(g.status).not.toBe(0)
    const ls = s.run(['/bin/ls', join(s.home, '.talos-land/approve')])
    expect(ls.status).not.toBe(0)
    expect(ls.stdout).toBe('')
  })

  it('cannot plant anything that would run later: a launch agent or a shell start-up file', () => {
    const s = standIn()
    mkdirSync(join(s.home, 'Library/LaunchAgents'), { recursive: true })
    for (const f of [
      'Library/LaunchAgents/x.plist',
      '.zshrc',
      '.zprofile',
      '.zshenv',
      '.bashrc',
      '.bash_profile',
      '.profile',
    ]) {
      const r = s.run(['/bin/sh', '-c', `echo planted > '${join(s.home, f)}'`])
      expect(r.status, f).not.toBe(0)
      expect(existsSync(join(s.home, f)), f).toBe(false)
    }
  })

  it('runs with a throwaway HOME (gone afterwards), and the caches point back at the real stores', () => {
    const s = standIn()
    const r = s.run(['/usr/bin/env'])
    expect(r.status, r.stderr).toBe(0)
    const env = Object.fromEntries(
      r.stdout
        .split('\n')
        .filter((l) => l.includes('='))
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    )
    expect(env.HOME).toMatch(/broker-home\./)
    expect(env.HOME).not.toBe(s.home)
    expect(env.XDG_CACHE_HOME).toBe(join(s.home, '.cache'))
    expect(env.npm_config_cache).toBe(join(s.home, '.npm'))
    expect(env.BUN_INSTALL_CACHE_DIR).toBe(join(s.home, '.bun/install/cache'))
    expect(env.PLAYWRIGHT_BROWSERS_PATH).toBe(join(s.home, 'Library/Caches/ms-playwright'))
    expect(readdirSync(s.tmp).filter((n) => n.startsWith('broker-home.'))).toEqual([]) // removed on exit
    expect(s.run(['/bin/sh', '-c', 'exit 7']).status).toBe(7) // the command's own status
  })

  it('cannot connect to a non-local address: an immediate error, not a wait (192.0.2.1 is TEST-NET-1)', () => {
    const s = standIn()
    const t0 = Date.now()
    const r = s.run([
      process.execPath,
      '-e',
      `const c = require('net').connect({host:'192.0.2.1', port:80});
       c.on('error', e => { console.log('error ' + e.code); process.exit(0) });
       c.on('connect', () => { console.log('connected'); process.exit(0) });
       setTimeout(() => { console.log('timeout'); process.exit(0) }, 8000)`,
    ])
    expect(r.stdout.trim()).toBe('error EPERM')
    expect(Date.now() - t0).toBeLessThan(scaled(6000))
    // and a hostname that resolves outside, by the same rule
    const h = s.run([
      process.execPath,
      '-e',
      `require('net').connect({host:'93.184.216.34', port:443}).on('error', e => { console.log('error ' + e.code); process.exit(0) }).on('connect', () => { console.log('connected'); process.exit(0) })`,
    ])
    expect(h.stdout.trim()).toBe('error EPERM')
  })

  describe('localhost stays reachable', () => {
    let srv: Server
    const up = () =>
      new Promise<number>((res) => {
        srv = createServer((c) => c.end('hello\n')).listen(0, '127.0.0.1', () =>
          res((srv.address() as { port: number }).port),
        )
      })
    afterAll(() => srv?.close())

    it('a test process can connect to a server on 127.0.0.1', async () => {
      const s = standIn()
      const port = await up()
      const r = await new Promise<{ out: string; code: number | null }>((res) => {
        let out = ''
        const p = spawn(
          'bash',
          [
            WRAP,
            process.execPath,
            '-e',
            `const c = require('net').connect({host:'127.0.0.1', port:${port}}); let d=''; c.on('data', x => d += x); c.on('end', () => { console.log('got ' + d.trim()); process.exit(0) }); c.on('error', e => { console.log('error ' + e.code); process.exit(1) })`,
          ],
          {
            env: {
              PATH: process.env.PATH ?? '',
              HOME: s.home,
              TMPDIR: s.tmp,
              BROKER_REAL_HOME: s.home,
              BROKER_PRIVATE_LIST: s.list,
            },
          },
        )
        p.stdout.on('data', (d) => {
          out += d
        })
        p.on('close', (code) => res({ out, code }))
      })
      expect(r.out.trim()).toBe('got hello')
      expect(r.code).toBe(0)
    })

    it('and a unix socket', async () => {
      const s = standIn()
      const sock = join(s.tmp, 's.sock')
      const u = createServer((c) => c.end('unix\n'))
      await new Promise<void>((res) => u.listen(sock, res))
      // async: the server lives in this process, so a blocking spawn would never let it answer
      const out = await new Promise<string>((res) => {
        let o = ''
        const p = spawn(
          'bash',
          [
            WRAP,
            process.execPath,
            '-e',
            `require('net').connect('${sock}').on('data', d => { console.log('got ' + String(d).trim()); process.exit(0) }).on('error', e => { console.log('error ' + e.code); process.exit(1) })`,
          ],
          {
            env: {
              PATH: process.env.PATH ?? '',
              HOME: s.home,
              TMPDIR: s.tmp,
              BROKER_REAL_HOME: s.home,
              BROKER_PRIVATE_LIST: s.list,
            },
          },
        )
        p.stdout.on('data', (d) => {
          o += d
        })
        p.on('close', () => res(o))
      })
      u.close()
      expect(out.trim()).toBe('got unix')
    })
  })

  it('the keychain service is out of reach: a keychain search that works outside reports the lookup failure inside (observed on this macOS)', () => {
    const s = standIn()
    const inside = s.run(['/usr/bin/security', 'find-generic-password', '-s', 'zz-no-such-service-zz'])
    const outside = spawnSync('/usr/bin/security', ['find-generic-password', '-s', 'zz-no-such-service-zz'], {
      encoding: 'utf8',
    })
    expect(outside.stderr).not.toContain('SecKeychainSearchCreateFromAttributes')
    expect(inside.stderr).toContain('SecKeychainSearchCreateFromAttributes')
  })
})

describe('broker-test-wrap.sh', () => {
  it('runs nothing when the sandbox cannot be started: exit 71, the command never ran (never a pass)', () => {
    const s = standIn()
    const marker = join(s.T, 'ran')
    const r = s.run(['/usr/bin/touch', marker], { BROKER_SANDBOX_EXEC: 'no-such-sandbox-program' })
    expect(r.status).toBe(71)
    expect(r.stderr).toContain('do not run unsandboxed')
    expect(existsSync(marker)).toBe(false)
  })
})

// skip: sandbox-exec exists on macOS only
describe.skipIf(!mac)('broker-test.sb: what a test may not change for the code that runs after it', () => {
  /** A repository with a linked worktree (the tree under test), a pin, a state folder and a log, and the wrapper run in the worktree. */
  function repoFixture() {
    const s = standIn()
    const binA = join(s.T, 'binA')
    const binB = join(s.T, 'binB')
    mkdirSync(binA)
    mkdirSync(binB)
    const path = `${binA}:${binB}:/usr/bin:/bin`
    const gitEnv = {
      PATH: path,
      HOME: s.home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Alex',
      GIT_AUTHOR_EMAIL: 'alex@example.com',
      GIT_COMMITTER_NAME: 'Alex',
      GIT_COMMITTER_EMAIL: 'alex@example.com',
    }
    const g = (cwd: string, ...a: string[]) => {
      const r = spawnSync('git', a, { cwd, env: gitEnv, encoding: 'utf8' })
      if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`)
      return r.stdout.trim()
    }
    // each protected path has a folder of its own above it, so a test can try to rename that parent alone
    for (const d of ['m', 'w', 'p', 's', 'l', 'free']) mkdirSync(join(s.T, d))
    const main = join(s.T, 'm/main')
    mkdirSync(main)
    g(main, 'init', '-q', '-b', 'main')
    writeFileSync(join(main, 'a.txt'), 'a\n')
    mkdirSync(join(main, '.githooks'))
    writeFileSync(join(main, '.githooks/pre-push'), '#!/bin/sh\n')
    g(main, 'add', '-A')
    g(main, 'commit', '-qm', 'base')
    const wt = join(s.T, 'w/wt')
    g(main, 'worktree', 'add', '-q', '--detach', wt)
    const pin = join(s.T, 'p/pin')
    mkdirSync(pin)
    const state = join(s.T, 's/state')
    mkdirSync(state)
    const log = join(s.T, 'l/broker.log')
    writeFileSync(log, '')
    mkdirSync(join(wt, 'scripts'), { recursive: true })
    const common = join(main, '.git')
    /** A shell line run inside the seatbelt, in the worktree. */
    const inside = (line: string) =>
      spawnSync('bash', [WRAP, '/bin/sh', '-c', line], {
        cwd: wt,
        encoding: 'utf8',
        env: {
          ...gitEnv,
          TMPDIR: s.tmp,
          BROKER_REAL_HOME: s.home,
          BROKER_PRIVATE_LIST: s.list,
          BROKER_PIN: pin,
          BROKER_STATE: state,
          BROKER_LOG: log,
          // what the broker's clean environment carries; the wrapper takes these out for the test step
          CHECK_EXTRA_RULES: s.list,
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'core.hooksPath',
          GIT_CONFIG_VALUE_0: '/dev/null',
        },
      })
    return { ...s, main, wt, pin, state, log, common, inside, g, binA, binB }
  }
  /** The write is refused and nothing is on disk. */
  const refused = (r: { status: number | null; stderr: string }, file: string) => {
    expect(r.status, file).not.toBe(0)
    expect(r.stderr, file).toContain('Operation not permitted')
    expect(existsSync(file), file).toBe(false)
  }

  it('cannot write into the pinned checkout', () => {
    const f = repoFixture()
    const file = join(f.pin, 'scripts-planted.sh')
    refused(f.inside(`echo x > '${file}'`), file)
  })

  it("cannot change the common git config, hooks/ or info/, nor a worktree's config.worktree, commondir or gitdir", () => {
    const f = repoFixture()
    const r = f.inside('git config core.hooksPath /somewhere')
    expect(r.status).not.toBe(0)
    expect(readFileSync(join(f.common, 'config'), 'utf8')).not.toContain('/somewhere')
    refused(f.inside(`echo x > '${join(f.common, 'hooks/pre-push')}'`), join(f.common, 'hooks/pre-push'))
    refused(f.inside(`echo x > '${join(f.common, 'info/exclude-planted')}'`), join(f.common, 'info/exclude-planted'))
    const wtDir = join(f.common, 'worktrees', 'wt')
    for (const n of ['config.worktree', 'commondir', 'gitdir']) {
      const before = existsSync(join(wtDir, n)) ? readFileSync(join(wtDir, n), 'utf8') : null
      const w = f.inside(`echo x > '${join(wtDir, n)}'`)
      expect(w.status, n).not.toBe(0)
      expect(existsSync(join(wtDir, n)) ? readFileSync(join(wtDir, n), 'utf8') : null, n).toBe(before)
    }
  })

  it("cannot change the .git file, the worktree's .githooks, or the main checkout's .githooks", () => {
    const f = repoFixture()
    const before = readFileSync(join(f.wt, '.git'), 'utf8')
    expect(f.inside(`echo x > '${join(f.wt, '.git')}'`).status).not.toBe(0)
    expect(readFileSync(join(f.wt, '.git'), 'utf8')).toBe(before)
    refused(
      f.inside(`mkdir -p '${join(f.wt, '.githooks')}' && echo x > '${join(f.wt, '.githooks/pre-push-new')}'`),
      join(f.wt, '.githooks/pre-push-new'),
    )
    refused(f.inside(`echo x > '${join(f.main, '.githooks/planted')}'`), join(f.main, '.githooks/planted'))
  })

  it('cannot write the broker state folder or the broker log', () => {
    const f = repoFixture()
    refused(f.inside(`echo x > '${join(f.state, 'results.tsv')}'`), join(f.state, 'results.tsv'))
    const w = f.inside(`echo forged >> '${f.log}'`)
    expect(w.status).not.toBe(0)
    expect(readFileSync(f.log, 'utf8')).toBe('')
  })

  it('cannot read or write a private list copy, wherever it sits (the file name is the rule)', () => {
    const f = repoFixture()
    const copy = join(f.wt, 'scripts/personal-denylist.txt')
    writeFileSync(copy, 'rule\n') // placed from outside, as the broker's stamp step does for a moment
    const r = f.inside(`cat '${copy}'`)
    expect(r.status).not.toBe(0)
    expect(r.stdout).toBe('')
    const w = f.inside(`echo x > '${join(f.wt, 'personal-denylist.txt')}'`)
    expect(w.status).not.toBe(0)
    expect(existsSync(join(f.wt, 'personal-denylist.txt'))).toBe(false)
  })

  it('cannot read the Syncthing folder', () => {
    const f = repoFixture()
    const dir = join(f.home, 'Library/Application Support/Syncthing')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.xml'), '<fake/>')
    const r = f.inside(`cat '${join(dir, 'config.xml')}'`)
    expect(r.status).not.toBe(0)
    expect(r.stdout).toBe('')
  })

  it('control: an ordinary file in the worktree and a commit there still work', () => {
    const f = repoFixture()
    const r = f.inside('echo fine > new.txt && git add new.txt && git commit -qm more')
    expect(r.status, r.stderr).toBe(0)
    expect(readFileSync(join(f.wt, 'new.txt'), 'utf8')).toBe('fine\n')
  })

  it("cannot rename any folder above a protected path and swap in its own: every parent of the pin, the common dir, the worktree's git dir, the worktree, the state folder and the log, up to /", () => {
    const f = repoFixture()
    const gitdir = join(f.common, 'worktrees', 'wt')
    const parents = new Set<string>()
    for (const p of [f.pin, f.common, gitdir, f.wt, f.state, f.log]) {
      let d = realpathSync(p)
      for (;;) {
        parents.add(d)
        if (d === '/') break
        d = dirname(d)
      }
    }
    // every ancestor folder this test can try (up to the temp folder's own parents: the rest is the same rule, checked on the three below it)
    const root = realpathSync(f.T)
    const tries = [...parents].filter((d) => d === root || d.startsWith(`${root}/`))
    expect(tries.length).toBeGreaterThanOrEqual(10)
    for (const d of tries) {
      if (d === f.T || d === root) continue // the test's own root is checked last (it holds the files the others live in)
      const r = f.inside(`mv '${d}' '${d}-old'`)
      expect(r.status, `mv ${d}`).not.toBe(0)
      expect(existsSync(d), d).toBe(true)
      expect(existsSync(`${d}-old`), `${d}-old`).toBe(false)
    }
    const top = f.inside(`mv '${root}' '${root}-old'`)
    expect(top.status).not.toBe(0)
    expect(existsSync(`${root}-old`)).toBe(false)
    // the folders above the temp folder, up to / (a real one: only a refused rename is tried, never a real one)
    for (const d of [dirname(root), dirname(dirname(root)), '/private', '/']) {
      expect(f.inside(`mv '${d}' '${d}-old'`).status, d).not.toBe(0)
    }
    // control: an unrelated folder beside them can be renamed, and a file made and moved inside a parent
    expect(f.inside(`mv '${join(f.T, 'free')}' '${join(f.T, 'free2')}'`).status).toBe(0)
    expect(f.inside(`echo x > '${join(f.T, 'w/x')}' && mv '${join(f.T, 'w/x')}' '${join(f.T, 'w/y')}'`).status).toBe(0)
  })

  it("cannot write into any folder of the gate's PATH (a planted git or pnpm would run outside the profile), nor the tool folders and settings", () => {
    const f = repoFixture()
    for (const dir of [f.binA, f.binB]) {
      const file = join(dir, 'git')
      refused(f.inside(`printf '#!/bin/sh\\n' > '${file}'`), file)
      expect(f.inside(`mkdir '${join(dir, 'sub')}'`).status).not.toBe(0)
    }
    for (const rel of [
      '.nvm/x',
      '.bun/x',
      '.bunfig.toml',
      '.config/pnpm/rc',
      'Library/pnpm/x',
      'Library/Preferences/pnpm/rc',
    ]) {
      mkdirSync(dirname(join(f.home, rel)), { recursive: true })
      refused(f.inside(`echo x > '${join(f.home, rel)}'`), join(f.home, rel))
    }
  })

  it('cannot write into the corepack cache (a planted pnpm.cjs would run unwrapped), nor rename the folders above it', () => {
    const f = repoFixture()
    const bin = join(f.home, '.cache/node/corepack/v1/pnpm/9.0.0/bin')
    mkdirSync(bin, { recursive: true })
    refused(f.inside(`echo planted > '${join(bin, 'pnpm.cjs')}'`), join(bin, 'pnpm.cjs'))
    const sub = join(f.home, '.cache/node/corepack/v1/pnpm/9.1.0')
    expect(f.inside(`mkdir -p '${sub}'`).status).not.toBe(0)
    expect(existsSync(sub)).toBe(false)
    const parent = join(f.home, '.cache/node')
    expect(f.inside(`mv '${parent}' '${parent}-old'`).status).not.toBe(0)
    expect(existsSync(`${parent}-old`)).toBe(false)
    // reading it is fine (the tools inside still find what is cached)
    writeFileSync(join(bin, 'cached.cjs'), 'x')
    expect(f.inside(`cat '${join(bin, 'cached.cjs')}'`).status).toBe(0)
  })

  it('cannot write the xcrun database in the user temp folder (the git launcher reads it)', () => {
    const f = repoFixture()
    const tmp = spawnSync('getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).stdout.trim()
    expect(tmp.endsWith('/')).toBe(true)
    const tag = `${process.pid}-${Date.now()}`
    const db = `${tmp}xcrun_db-brokertest-${tag}`
    const ok = `${tmp}xcrun_dX-brokertest-${tag}`
    try {
      const r = f.inside(`echo planted > '${db}'`)
      expect(r.status).not.toBe(0)
      expect(r.stderr).toContain('Operation not permitted')
      expect(existsSync(db)).toBe(false)
      // control: another name in the same folder is not affected by the rule
      expect(f.inside(`echo fine > '${ok}'`).status).toBe(0)
      expect(existsSync(ok)).toBe(true)
    } finally {
      rmSync(db, { force: true })
      rmSync(ok, { force: true })
    }
  })

  it('a test may make its own personal-denylist.txt in its run folder, but not one anywhere else', () => {
    const f = repoFixture()
    const tmp = realpathSync(tmpdir())
    const run = mkdtempSync(join(tmp, 'talos-vitest-run-'))
    try {
      mkdirSync(join(run, 'case/scripts'), { recursive: true })
      expect(f.inside(`echo rule > '${join(run, 'case/scripts/personal-denylist.txt')}'`).status).toBe(0)
      expect(existsSync(join(run, 'case/scripts/personal-denylist.txt'))).toBe(true)
      // the same name in the tree under test is still refused
      refused(f.inside(`echo rule > '${join(f.wt, 'personal-denylist.txt')}'`), join(f.wt, 'personal-denylist.txt'))
    } finally {
      rmSync(run, { recursive: true, force: true })
    }
  })

  it("a test step does not get the broker's no-hooks git setting or the private list's name, but the broker's own git does", () => {
    const f = repoFixture()
    const r = f.inside(
      'env | grep -E "^(GIT_CONFIG_COUNT|GIT_CONFIG_KEY_0|GIT_CONFIG_VALUE_0|CHECK_EXTRA_RULES)=" | wc -l; git config --get core.hooksPath || echo none',
    )
    expect(r.status).toBe(0)
    expect(r.stdout.trim().split('\n')).toEqual(['0', 'none'])
  })
})
