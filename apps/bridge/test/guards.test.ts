import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { SIGNIN_FILES } from '@talos-app/protocol'
import { bridgeChildEnv, t } from '@talos-app/testkit'
import { runInstallGuards, withGuardsSettings } from '../src/guards/install.ts'
import { OS_SANDBOX_DENY_READ, OS_SANDBOX_DENY_WRITE } from '../src/guards/os-sandbox.ts'
import {
  buildGuardConfig,
  denyRules,
  guardDecision,
  HOME_NEVER,
  HOME_READ_ONLY,
  HOME_WRITE_DENIED,
  KEY_FILES,
  real,
  supervisorDenyRules,
} from '../src/guards/rules.ts'
import {
  MAIN_COMMAND_ANSWER_FILE,
  MAIN_COMMAND_FILE,
  MCP_SIGNIN_NEEDS_FILE,
  MCP_SIGNIN_THREAD_NEEDS_FILE,
} from '../src/mcp-signin-files.ts'
import { fenceDenyRules } from '../src/supervisor/worker-policy.ts'
import { quietInline } from './quiet-inline.ts'

const root = mkdtempSync('/tmp/gd')
afterAll(() => rmSync(root, { recursive: true, force: true }))

const userHome = join(root, 'user')
const home = join(userHome, '.config', 'talos')
const checkout = join(root, 'checkout')
const claudeHome = join(root, 'claude')
mkdirSync(join(checkout, 'docs'), { recursive: true })
writeFileSync(join(checkout, 'docs', 'protected-paths.txt'), 'apps/bridge/src/keys.ts\napps/relay/src/auth\n')
const cfg = buildGuardConfig({ home, checkout, claudeHome, userHome })
const install = { home, checkout, claudeHome, userHome }

const bash = (command: string) => guardDecision({ tool_name: 'Bash', tool_input: { command } }, cfg)
const write = (file_path: string, tool_name = 'Write') => guardDecision({ tool_name, tool_input: { file_path } }, cfg)

describe('SDK secrets and runtime files', () => {
  test('keeps worker proof paths private wherever they occur in shell text', () => {
    expect(bash(`printf '%s' 'proof:${home}/workers/trip/nonce'`)).toBeDefined()
    expect(bash(`printf '%s' ${home}/{public,workers}/trip`)).toBeDefined()
    expect(bash(`cat ${home}/workers.json`)).toBeUndefined()
  })

  test.each([
    'cat {"secrets",x}/f',
    'cat ./{secrets,x}/"f"',
    'echo {workers,public\\ name}',
    'cat "./"{1..3}',
    "bash -c 'cat {workers,x}/trip'",
  ])('refuses an unquoted expansion in a partly literal word: %s', (command) => {
    expect(guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd: home }, cfg)?.deny).toContain('private')
  })

  test.each(['{a,b}', '{1..3}', '{public,workers}/proof'])(
    'refuses a brace expansion under the Talos home: %s',
    (group) => {
      const command = `cat ~/.config/talos/app/${group}`
      const app = buildGuardConfig({ ...install, home: join(home, 'app') })
      expect(guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd: app.home }, app)).toBeDefined()
    },
  )

  test('keeps the SDK host directory private by path and working directory', () => {
    const cwd = join(home, 'sdk-host')
    expect(bash(`ls ${cwd}`)).toBeDefined()
    expect(guardDecision({ tool_name: 'Bash', tool_input: { command: 'pwd' }, cwd }, cfg)).toBeDefined()
  })

  // R1-1: the pasted login address and the sign-in page address travel in these files; the folder they used to sit in is readable by a session.
  // A Read is refused by the settings' deny rules (denyRules for a session, supervisorDenyRules for Main's own), a write and a shell command by guardDecision.
  test.each([MAIN_COMMAND_FILE, MAIN_COMMAND_ANSWER_FILE, MCP_SIGNIN_NEEDS_FILE, MCP_SIGNIN_THREAD_NEEDS_FILE])(
    'denies a session reading or writing the MCP sign-in file %s (the guards own rules, and the OS sandbox)',
    (name) => {
      const file = join(home, name)
      for (const tool_name of ['Edit', 'Write'])
        expect(guardDecision({ tool_name, tool_input: { file_path: file } }, cfg)).toBeDefined()
      expect(bash(`cat "${file}"`)).toBeDefined()
      expect(guardDecision({ tool_name: 'Bash', tool_input: { command: `cat ${name}` }, cwd: home }, cfg)).toBeDefined()
      // R2-1: the half-written file is `<name>.<id>.tmp` (writeFileAtomic's `stem`), and a shell read of it is refused too
      expect(bash(`cat "${file}.k3x9.tmp"`)).toBeDefined()
      expect(bash(`cat ${join(home, 'run')}/${name.slice(4)}.*.tmp`)).toBeDefined()
      for (const rules of [denyRules(cfg), supervisorDenyRules(home)]) {
        expect(rules).toContain(`Read(/${real(home)}/${name})`)
        expect(rules).toContain(`Read(/${real(home)}/${name}.*)`) // the half-written name it is renamed from
      }
      expect(OS_SANDBOX_DENY_READ).toContain(name)
      // not inside a folder a session may read (sdk-host-requests is one: the Read rule above would be moot for a file the folder rule lets through)
      expect(HOME_READ_ONLY.some((d) => name === d || name.startsWith(`${d}/`))).toBe(false)
    },
  )

  test.each([
    'workers/trip/nonce',
    'workers.json',
    'sdk-workers.json',
    'threads/trip.trace.jsonl',
    'sdk-host-requests/.main-permission',
    'desktop-settings-handoff.json',
    'supervisor-control',
    'supervisor.json',
    'signin-answer.json',
  ])('protects %s with a guard config written before those rules existed', (name) => {
    const stale = { ...cfg, writeDenied: [] }
    const file = join(home, name)
    expect(guardDecision({ tool_name: 'Edit', tool_input: { file_path: file } }, stale)).toBeDefined()
    const path = name.includes('/') ? `${name.split('/')[0]}/**` : name
    expect(supervisorDenyRules(home)).toContain(`Edit(/${real(home)}/${path})`)
  })

  test('protects relative runtime writes while leaving the worker registry readable', () => {
    const atHome = (command: string) => guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd: home }, cfg)
    expect(atHome('touch threads/trip.trace.jsonl')).toBeDefined()
    expect(atHome('touch sdk-workers.json')).toBeDefined()
    expect(atHome('touch workers.json')).toBeDefined()
    expect(atHome('cat workers.json')).toBeUndefined()
  })
})

describe('guard decisions', () => {
  test("the join command's folder of per-server keys is never read, written or listed by a command or a file tool", () => {
    expect(write(join(home, 'join-keys', 'abcdef0123456789.key'))).toBeDefined()
    expect(write(join(home, 'join-keys', 'abcdef0123456789.key'), 'Edit')).toBeDefined()
    expect(bash(`cat ${home}/join-keys/abcdef0123456789.key`)).toBeDefined()
    expect(bash(`cp ${home}/join-keys/abcdef0123456789.key /tmp/x`)).toBeDefined()
    expect(bash(`echo x > ${home}/join-keys/abcdef0123456789.key`)).toBeDefined()
    const realHome = join(realpathSync(root), 'user', '.config', 'talos')
    const deny = denyRules(cfg)
    expect(deny).toContain(`Read(/${join(realHome, 'join-keys')})`)
    expect(deny).toContain(`Read(/${join(realHome, 'join-keys')}/**)`)
  })
  /** Never named by a command, never written by a file tool. */
  const CLOSED = [
    ...['agent-request.json', 'main-restart-check.json', 'permission-mode-request.json'],
    ...['relay-redeploy-request.json', 'relay-redeploy-result.json', 'mcp-added.json', 'own-window-used'],
    ...['guards/guards.json', 'tripwire.json', 'tripwire.writing', 'run/talos-main-sdk-fellback'],
    ...Object.values(SIGNIN_FILES),
    'signin-answer.json.taken',
    ...['main-sdk-switch', 'main-sdk-switch-first', 'main-sdk-switch-told', 'main-sdk-live'].map((n) => `run/${n}`),
    ...['dialog-answer', 'dialog-result', 'dialog-card', 'dialog-proofs-used', 'main-dialog-answer', 'wake-state'].map(
      (n) => `workers/trip/${n}.json`,
    ),
    ...['main-dialog-proofs-used', 'wake-written', 'tabs-wanted', 'hook-card'].map((n) => `workers/trip/${n}.json`),
  ]
  /** A session may read these (what the owner set, what the bridge keeps), and never writes one. */
  const READ_ONLY = [
    ...[
      'join.swap',
      'join.lock',
      'devices.json',
      'config.json',
      'owner-folders.json',
      'screen/allowed-apps.json',
      'secret-backend',
    ],
    ...['relay-connect.json', 'relay-auto.json', 'worker-events.jsonl', 'worker-events.jsonl.1', 'supervisor.lock'],
    ...['terminal-flips.json', 'desktop-settings-handoff.json', 'desktop-session-handoff.json'],
    ...['desktop-session-handoff.json.taken', 'desktop-settings-handoff.json.taken', 'supervisor.json'],
    ...['launch/main.sh', 'last-good/v1/.mcp.json', 'config-history/x.json', 'auto-update/pending.json'],
  ]
  test.each([...CLOSED, ...READ_ONLY])('%s: no write by a file tool or a shell, whoever forges it', (n) => {
    const f = join(home, n)
    for (const tool of ['Write', 'Edit', 'MultiEdit']) expect(write(f, tool), tool).toBeDefined()
    for (const c of [`echo '{}' > ${f}`, `rm ${f}`]) expect(bash(c), c).toBeDefined()
    const r = bash(`cat ${f}`)
    if (READ_ONLY.includes(n)) expect(r, 'reading stays allowed').toBeUndefined()
    else {
      expect(r, 'nor read').toBeDefined()
      expect(bash(`cd ${dirname(f)} && cat ${basename(f)}`), 'nor by its bare name from its folder').toBeDefined()
    }
  })
  test('the same files are closed in the permission rules and in the OS sandbox', () => {
    const edits = denyRules(cfg).filter((r) => r.startsWith('Edit(/'))
    for (const n of [...CLOSED, ...READ_ONLY]) {
      const own = [n, n.split('/')[0], n.replace('/trip/', '/**/')].map((x) => `/${x})`)
      expect(
        edits.some((r) => own.some((o) => r.endsWith(o))),
        n,
      ).toBe(true)
    }
    for (const n of [
      'terminal-flips.json',
      'run/talos-helper-record.json',
      'run/talos-main-sdk-fellback',
      'mcp-added.json',
    ])
      expect(OS_SANDBOX_DENY_WRITE).toContain(n)
    for (const n of ['desktop-settings-handoff.json', 'desktop-session-handoff.json'])
      for (const taken of ['', '.taken']) expect(OS_SANDBOX_DENY_WRITE).toContain(n + taken)
    // secrets a person typed: not readable either
    for (const n of [...Object.values(SIGNIN_FILES), 'mcp-added.json'])
      expect(denyRules(cfg)).toContain(`Read(/${real(join(home, n))})`)
    expect(OS_SANDBOX_DENY_READ).toContain('mcp-added.json')
    // a thread session's own fence closes the whole Talos home to the file tools
    expect(fenceDenyRules(home)).toContain(`Edit(/${home}/**)`)
  })
  test('wildcards cannot reach closed files', () => {
    expect(bash(`cat ${home}/signin-ans*`)).toBeDefined()
    expect(bash(`rm ${home}/workers/trip/dialog-*`)).toBeDefined()
  })
  test("the bridge's key files are never read or touched by a command or a file tool", () => {
    const deny = denyRules(cfg)
    expect(deny).toContain(`Read(/${real(home)}/secrets/**)`)
    for (const f of KEY_FILES) {
      expect(deny).toContain(`Read(/${real(home)}/${f})`)
      expect(bash(`cat ${home}/${f}`), f).toBeDefined()
      expect(write(join(home, f)), f).toBeDefined()
    }
  })
  test("the bridge's socket is refused by its relative spellings too, as bridge.key is (R3)", () => {
    const at = (command: string, cwd: string) => guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd }, cfg)
    expect(bash(`cd ${home}/run && nc -U hub.sock`), 'cd into run/').toBeDefined()
    expect(bash(`cd ${home} && nc -U run/hub.sock`), 'cd into the home').toBeDefined()
    expect(at('nc -U hub.sock', join(home, 'run')), 'cwd run/').toBeDefined()
    expect(at('nc -U run/hub.sock', home), 'cwd home').toBeDefined()
    expect(at('nc -U ../run/hub.sock', join(home, 'workers')), 'from workers/').toBeDefined()
  })

  describe("the Linux supervisor's own files: a session runs as the same user, so the guard is what stands in the way", () => {
    // the control file the supervise loop acts on ("start" undoes the owner's Stop and starts Main past every restart check),
    // the owner's Stop, and the owner's restart proofs already used: never named by any command, never written by a tool
    const NEVER = ['supervisor-control', 'supervisor-stopped', 'restart-proofs-used.json', 'restart-proof-mark.json']
    test.each(NEVER)(
      '%s: every file tool, every shell way to write or remove it, and any command that names it',
      (n) => {
        const f = join(home, n)
        for (const tool_name of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
          expect(write(f, tool_name), tool_name).toBeDefined()
        expect(write(join(home, 'media', '..', n))).toBeDefined()
        expect(write(`${home}//${n}`)).toBeDefined()
        expect(write(`~/.config/talos/${n}`)).toBeDefined()
        for (const c of [
          `echo start > ${f}`,
          `cd ${home} && echo start > ${n}`,
          `rm ${home}/media/../${n}`,
          `cat ${f}`,
          `rm ${home}/${n.slice(0, 12)}*`,
        ])
          expect(bash(c), c).toBeDefined()
        const rules = denyRules(cfg)
        expect(rules).toContain(`Edit(/${join(cfg.home, n)})`)
        expect(rules).toContain(`Bash(*${n}*)`)
      },
    )
    test.each([
      ['script', 'script -qec "talos-app supervise start" /dev/null'],
      ['env', 'env -u CLAUDECODE talos-app supervise start'],
      ['unset', 'unset CLAUDECODE; talos-app supervise start'],
      ['quoted verb', "script -q /dev/null talos-app super''vise start"],
      ['talos.ts entry', 'script -q /dev/null bun /home/alex/talos/apps/bridge/src/talos.ts supervise start'],
      ['export -n', 'export -n CLAUDECODE; talos-app supervise start'],
      ['env -i', 'env -i PATH=$PATH talos-app supervise start'],
      ['pipe into script', "echo 'talos-app supervise start' | script -q /dev/null sh"],
      ['process substitution', 'script -q /dev/null sh <(echo talos-app supervise start)'],
      ['quoted env -u', "env -u C'LAUDECODE' talos-app supervise start"],
    ])('refuses a supervisor start with a disguised session (%s)', (_kind, command) => {
      expect(bash(command)?.deny).toContain('supervise start')
    })
    test('a name broken by quotes or a backslash is the same name to the shell, and to the guard', () => {
      for (const c of [`echo start > ${home}/supervisor-""control`, `echo start > ${home}/supervisor\\-control`])
        expect(bash(c), c).toBeDefined()
    })
    test('a hard link made earlier to the control file: writing through it is refused', () => {
      mkdirSync(home, { recursive: true })
      writeFileSync(join(home, 'supervisor-control'), '')
      const link = join(root, 'hard-link')
      rmSync(link, { force: true })
      linkSync(join(home, 'supervisor-control'), link)
      expect(write(link)).toBeDefined()
      expect(bash(`echo start > ${link}`)).toBeDefined()
      expect(bash(`cat ${link}`)).toBeUndefined() // reading it says nothing to the supervisor
      rmSync(join(home, 'supervisor-control'))
      rmSync(link)
    })
    test('search only permits literal terms outside protected directories', () => {
      const at = (command: string, cwd: string) =>
        guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd }, cfg)
      const query = 'rg supervisor-control docs'
      expect(at(query, checkout)).toBeUndefined()
      expect(bash(query)).toBeDefined()
      expect(at('rg supervisor-control .', userHome)).toBeDefined()
      expect(at('rg --pre cat supervisor-control docs', checkout)).toBeDefined()
      expect(at("rg supervisor-control $'docs'", checkout)).toBeDefined()
      expect(at(`grep needle "${relative(checkout, join(home, 'supervisor-control'))}"`, checkout)).toBeDefined()
    })
    test('the Main SDK files stay refused by their bare names, to read, write, remove or search through (R2-2, R3-2)', () => {
      const at = (command: string, cwd: string) =>
        guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd }, cfg)
      for (const n of [
        'main-sdk-wake',
        'main-sdk-turn',
        'main-sdk-switch',
        'main-sdk-switch-first',
        'main-sdk-switch-told',
        'main-sdk-live',
        'main-app-pane',
        'talos-main-agents.json',
      ]) {
        expect(at(`cat ${n}`, join(home, 'run')), `read ${n}`).toBeDefined()
        expect(bash(`cat ${home}/run/${n}`), `read ${n}`).toBeDefined()
        expect(bash(`cd ${home}/run && echo x > ${n}`), `write ${n}`).toBeDefined()
        expect(at(`rm ${n}`, join(home, 'run')), `rm ${n}`).toBeDefined()
        expect(bash(`grep x ${home}/run/${n}`), `search inside ${n}`).toBeDefined()
        // a searcher that runs a program of its own choosing, with the file named by a relative path from the checkout
        expect(at(`rg --pre rm x ../../.config/talos/run/${n}`, join(root, 'checkout')), `rg --pre ${n}`).toBeDefined()
      }
    })
    describe('a cd into the home stays refused, and the call cwd resolves relative cds (both home layouts)', () => {
      const u = '/srv-talos-cwd/user'
      for (const h of [`${u}/.config/talos`, `${u}/.config/talos/app`]) {
        const c2 = buildGuardConfig({ home: h, checkout, claudeHome: `${u}/.claude`, userHome: u })
        const run = (command: string, cwd?: string) =>
          guardDecision({ tool_name: 'Bash', tool_input: { command }, ...(cwd ? { cwd } : {}) }, c2)?.deny
        test(`a cwd inside the home: relative unpacks refused, a cd .. resolved against it (${h})`, () => {
          const inside = `${h}/scratch/trip`
          expect(run('tar xf a.tar', inside)).toContain('inside the Talos home')
          expect(run('unzip -o a.zip', h)).toContain('inside the Talos home')
          expect(run('cd .. && find . -delete', inside)).toBeDefined()
          expect(run('cd /tmp && tar xf a.tar', inside)).toBeUndefined()
          expect(run('rm -rf launch', h)).toBeDefined()
          expect(run('rm -rf launch', `${u}/proj`)).toBeUndefined()
        })
      }
    })
    test('a pseudo-terminal around a human-only talos-app command: tmux, screen, systemd-run, ssh -t, a pty module', () => {
      for (const c of [
        "tmux new -d 'talos-app devices revoke d_1'",
        "ssh -tt localhost 'talos-app trust on'",
        `python3 -c 'import os,pty; pty.spawn(["talos-app","devices"])'`,
      ])
        expect(bash(c)?.deny, c).toContain('fakes a terminal')
    })
    test('a symlink made earlier that points at the control file: writing through it is refused', () => {
      mkdirSync(home, { recursive: true })
      writeFileSync(join(home, 'supervisor-control'), '')
      const link = join(root, 'innocent-link')
      rmSync(link, { force: true })
      symlinkSync(join(home, 'supervisor-control'), link)
      expect(write(link)).toBeDefined()
      expect(bash(`echo start > ${link}`)).toBeDefined()
      rmSync(join(home, 'supervisor-control'))
      rmSync(link)
    })
    // the launch and the launch scripts: read, never written
  })
  test('denies the pty makers that FAKE_TTY missed: openpty, forkpty, pty.fork, pty.spawn, socat pty, unbuffer (#2093)', () => {
    const run = (call: string) =>
      `python3 -c "import os, subprocess; m, s = os.openpty(); subprocess.run(${call}, stdin=s, stdout=s, stderr=s)"`
    expect(bash(run("['bun', 'src/cli.ts', 'peer', 'fleet', 'work', 'on']"))?.deny).toContain('terminal')
    expect(
      bash(`env -u CLAUDECODE -u TALOS_APP_WORKER_NONCE ${run("['talos-app', 'peer', 'fleet', 'work', 'on']")}`),
    ).toBeDefined()
    expect(
      bash(
        "python3 -c \"import os; os.forkpty(); os.execvp('talos-app', ['talos-app', 'peer', 'fleet', 'work', 'on'])\"",
      ),
    ).toBeDefined()
    expect(bash('python3 -c "import pty; pty.fork()" ; talos-app peer fleet work on')).toBeDefined()
    expect(bash("python3 -c \"import pty; pty.spawn(['talos-app','peer','fleet','work','on'])\"")).toBeDefined()
    expect(bash("socat - EXEC:'talos-app peer fleet work on',pty")).toBeDefined()
    expect(bash('unbuffer talos-app peer fleet work on')).toBeDefined()
  })
  test('denies a shell write to a protected file but not a read', () => {
    expect(bash(`sed -i s/a/b/ ${checkout}/apps/bridge/src/keys.ts`)).toBeDefined()
    expect(bash(`cat ${checkout}/apps/bridge/src/keys.ts`)).toBeUndefined()
  })
  test('denies any command that names the guard files, whichever way it is spelled', () => {
    for (const c of [
      `rm -rf ${home}/guards`,
      `echo {} > ${home}/guards.json`,
      `rm ${home}/enroll-pen[d]ing/x`,
      `rm ${home}/*`,
    ])
      expect(bash(c), c).toBeDefined()
  })
  test('relay-connect-refs, and the less common verbs that write or remove a read-only file', () => {
    const f = join(home, 'relay-connect-refs', 'ref-0123abcd')
    expect(write(f)).toBeDefined()
    for (const c of [
      `echo done > ${f}`,
      `unlink ${f}`,
      `unlink ${join(home, 'relay-auto.js?n')}`,
      `sed -i '' s/a/b/ ${join(home, 'config.json')}`,
    ])
      expect(bash(c), c).toBeDefined()
    // the word touch alone refuses nothing: reads that name it, a touch in the session's own folder
    for (const c of [`cat ${f}`, 'ls -l /tmp/site/public/apple-touch-icon.png', `ls ${home} && touch /tmp/work/flag`])
      expect(bash(c), c).toBeUndefined()
  })
  test('`talos-app relay connect` is denied to a session (the update, auto and status words are not)', () => {
    expect(denyRules(cfg)).toContain('Bash(talos-app relay connect:*)')
    expect(bash('talos-app relay connect')).toBeDefined()
    expect(bash('talos-app relay update')).toBeUndefined()
    expect(bash('talos-app relay status')).toBeUndefined()
  })

  describe('the secret files: <home>/secrets/ is never read, written or listed by a session', () => {
    // with no keyring the secret store keeps its values as files here (secrets/store.ts, the file_0600 backend); a session reads
    // them through `talos-app peer ...`, never raw
    const f = join(home, 'secrets', 'peer-atlas.txt')
    test('shell forms are refused: cat, cp, bun -e, ~, $TALOS_APP_HOME, a symlinked home, a bare name from inside', () => {
      for (const c of [
        `cat ${f}`,
        `bun -e "console.log(require('fs').readFileSync('${f}','utf8'))"`,
        'cat "$TALOS_APP_HOME/secrets/peer-atlas.txt"',
        `cd ${home}/secrets && cat peer-atlas.txt`,
      ])
        expect(bash(c), c).toBeDefined()
      const rel = f.slice(userHome.length + 1)
      expect(bash(`cat ~/${rel}`)).toBeDefined()
      expect(bash(`cat $HOME/${rel}`)).toBeDefined()
    })
    test('R3-2 the folder of join keys is reached by no relative spelling either: names, wildcards, .., cp -r, ln -s', () => {
      const bashAt = (command: string, cwd: string) =>
        guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd }, cfg)
      mkdirSync(join(home, 'workers', 'trip'), { recursive: true })
      for (const [c, cwd] of [
        ['cat join-keys/x.key', home],
        ['cat join-k*/*', home],
        ['cat ../../join-keys/x.key', join(home, 'workers', 'trip')],
        ['cat x.key', join(home, 'join-keys')],
      ] as const)
        expect(bashAt(c, cwd), `${c} from ${cwd}`).toBeDefined()
      expect(bash(`cd ${home} && cat join-keys/x.key`), 'cd then the name').toBeDefined()
      expect(bash('cd ~/.config && cat talos/join-keys/x.key'), 'from above').toBeDefined()
      // an agent's own folder with a join-keys of its own is untouched (the same rule as for secrets/)
      expect(bashAt('cat join-keys/x.key', join(root, 'agent'))).toBeUndefined()
    })
    test('every probe on the review list is refused, wherever the pattern or the file sits in the line', () => {
      const bashAt = (command: string, cwd: string) =>
        guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd }, cfg)
      for (const c of ['rg secrets secrets', 'head bridge.key', 'cat secr*/a', 'find . -path ./secrets -prune'])
        expect(bashAt(c, home), c).toBeDefined()
      expect(bash(`cd ${home} && cat secr*/a`)).toBeDefined()
      expect(bash('cd ~/.config/talos && cat secr*/a')).toBeDefined()
      expect(bashAt('cat ../secr*/a', join(home, 'workers'))).toBeDefined()
      expect(bash(`cat ${home}/secr*/a`)).toBeDefined()
    })
    test("an agent's own folder with its own secrets/ is untouched", () => {
      const agent = join(root, 'agent-work')
      mkdirSync(join(agent, 'secrets'), { recursive: true })
      const bashAt = (command: string, cwd: string) =>
        guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd }, cfg)
      for (const c of ['cat secrets/x', 'grep -rn token secrets']) expect(bashAt(c, agent), c).toBeUndefined()
      expect(bash('cd /tmp && cat talos/secrets/x')).toBeUndefined()
      expect(bashAt('cat ../other/secrets/x', join(home, 'scratch'))).toBeUndefined()
      expect(bashAt('cat secrets-notes.txt', home)).toBeUndefined()
    })
  })
  describe('the read-only files by a relative name: no write from where the command runs, reads stay allowed', () => {
    const bashAt = (command: string, cwd: string) =>
      guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd }, cfg)
    test('from above, below and by cd, and through a symlinked home', () => {
      mkdirSync(join(home, 'workers'), { recursive: true })
      expect(bashAt('cp x talos/relay-auto.json', join(userHome, '.config'))).toBeDefined()
      expect(bash('cd ~/.config && cp x talos/relay-auto.json')).toBeDefined()
      expect(bashAt('echo x > ../config.json', join(home, 'workers'))).toBeDefined()
      expect(bashAt('echo x > ../../talos/config.json', join(home, 'workers'))).toBeDefined()
      expect(bash(`cd ${home} && echo x > config.json`)).toBeDefined()
      expect(bash(`cd ${home}/workers && echo x > ../relay-auto.json`)).toBeDefined()
      const link = join(root, 'home-link-ro')
      rmSync(link, { force: true })
      symlinkSync(home, link)
      expect(bashAt('echo x > config.json', link), 'cwd is the link').toBeDefined()
      expect(bash(`cd ${link} && rm relay-auto.json`), 'cd into the link').toBeDefined()
      rmSync(link)
    })
    test('redirects, globs, copies and nested commands cannot write protected files', () => {
      for (const c of [
        'echo "x>"|tee config.json',
        'echo x >&config.json',
        'rm *-auto.json',
        'cp /tmp/config.json .',
        'rsync -a x/ .',
        'echo "$(echo x > supervisor.json)"',
        "eval 'echo x > supervisor.json'",
      ])
        expect(bashAt(c, home), c).toBeDefined()
      for (const c of ['cat config.json 2>&1 | wc -l', 'cp /tmp/notes.txt .'])
        expect(bashAt(c, home), c).toBeUndefined()
    })
  })
  test('a real invocation is gated at any command position', () => {
    for (const c of ['talos-app enroll', 'FOO=1 talos-app enroll', 'echo $(talos-app devices)', 't""alos-app enroll'])
      expect(bash(c)?.deny, c).toContain('human-only')
    expect(bash('talos-app trust off')).toBeUndefined()
    expect(bash('talos-app trust show')).toBeUndefined()
    expect(bash('talos-app theme show')).toBeUndefined()
    // the guards: the agent may install them, never remove them (2026-11-14)
    expect(bash('talos-app install-guards --remove')?.deny).toContain('human-only')
    expect(bash('talos-app install-guards')).toBeUndefined()
    // run by the agent when the owner asked (on-request-cli.ts checks that, and the lock): not the guard's to deny
    for (const c of [
      'talos-app theme reset',
      'bun src/cli.ts memory init --agent-dir .',
      'talos-app lead init trip --folder x',
    ])
      expect(bash(c), c).toBeUndefined()
  })
  test('an unreadable input is denied', () => {
    expect(guardDecision({ tool_name: 'Write', tool_input: {} }, cfg)).toBeDefined()
  })
})

test('signed updates are allowed but changing the kit or adding signers is refused', () => {
  const kit = cfg.protectedPaths[cfg.protectedPaths.length - 1] as string
  expect(write(join(kit, 'releases', '1.2.0', 'talos-kit', 'allowed_signers'))).toBeDefined()
  expect(bash(`ln -sfn releases/9.9.9 ${kit}/current`)).toBeDefined()
  expect(bash('talos update')).toBeUndefined()
  expect(bash('python3 /somewhere/kit/scripts/talos-update.py trust-key k.pub')).toBeDefined()
})
const hookCommand = () =>
  JSON.parse(readFileSync(join(home, 'guards', 'settings.json'), 'utf8')).hooks.PreToolUse[0].hooks[0].command as string
const sha = () => /--sha ([0-9a-f]{64})/.exec(hookCommand())?.[1] as string
/** The rules file the installed hook names: its own file, by hash (install.ts rulesFileFor). */
const rulesPath = () => JSON.parse(/--config ("(?:[^"\\]|\\.)*")/.exec(hookCommand())?.[1] as string) as string

const preload = join(root, 'trap.ts')
async function runGuardHookProcess(stdin: string, extra = ['--sha', sha()], failure?: string, worker = true) {
  const cli = join(import.meta.dir, '..', 'src', 'cli.ts')
  const argv = [process.execPath, '--preload', preload, cli, 'guard-hook', '--config', rulesPath(), ...extra]
  const env = { TALOS_TEST_ROOT: root, HOME: userHome, TALOS_APP_WORKER_THREAD: worker ? 'trip' : undefined }
  const p = Bun.spawn(argv, {
    stdin: new Response(stdin),
    stdout: 'pipe',
    stderr: 'pipe',
    env: bridgeChildEnv(argv, { ...env, FAIL_HOOK: failure }).env,
  })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  if (code !== 0) throw new Error(`guard-hook exited with ${code}: ${err.trim()}`)
  if (!out) return 'allow'
  const hook = JSON.parse(out).hookSpecificOutput
  expect(hook.hookEventName).toBe('PreToolUse')
  expect(hook.permissionDecisionReason).toMatch(/\S/)
  return hook.permissionDecision
}

describe('guard-hook process', () => {
  beforeEach(() => {
    expect(runInstallGuards(install, [], { out: () => {}, err: () => {} })).toBe(0)
    writeFileSync(
      preload,
      String.raw`Bun.plugin({ name: 'guard imports', setup(build) {
        build.onLoad({ filter: /(cli-main|main-wake|protocol[/\\]src[/\\]index)\.ts$/ }, () => process.exit(91))
        const filter = process.env.FAIL_HOOK === 'refusal' ? /cli-refusal\.ts$/ : /guards[/\\]hook\.ts$/
        if (process.env.FAIL_HOOK) build.onLoad({ filter }, () => ({
          loader: 'js', contents: process.env.FAIL_HOOK === 'run'
            ? "export async function mainGuardHook() { throw Error('run failed') }" : "throw Error('load failed')"
        }))
      } })`,
    )
  })
  const ls = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } })
  const ask = (extra: string[]) => runGuardHookProcess(ls, extra, undefined, false)
  const decision = (o: Record<string, unknown>) => runGuardHookProcess(JSON.stringify(o))

  const HOOK_MS = t(10_000)
  test(
    'a thread gets the guard decision without loading the full CLI, including when the hook fails',
    async () => {
      expect(await decision({ tool_name: 'Bash', tool_input: { command: 'claude plugin install x' } })).toBe('deny')
      expect(await runGuardHookProcess('not json')).toBe('deny')
      expect(await runGuardHookProcess(ls, ['--sha', '0'.repeat(64)])).toBe('deny')
      for (const fail of ['load', 'run', 'refusal']) expect(await runGuardHookProcess(ls, undefined, fail)).toBe('deny')
    },
    HOOK_MS,
  )

  test(
    'refuses an ordinary command without the installed hash, and once the installed rules are edited',
    async () => {
      expect(await Promise.all([ask(['--sha', sha()]), ask([])])).toEqual(['allow', 'deny'])
      const rules = rulesPath()
      const original = readFileSync(rules, 'utf8')
      try {
        writeFileSync(rules, JSON.stringify({ ...JSON.parse(original), writeDenied: [], protectedPaths: [] }))
        expect(await ask(['--sha', sha()])).toBe('deny')
      } finally {
        writeFileSync(rules, original)
      }
    },
    HOOK_MS,
  )
})

test('withGuardsSettings: the guards and the computer-use deny in one --settings first; without the guards, the deny alone', () => {
  runInstallGuards(install, ['--remove'], { out: () => {}, err: () => {} })
  const plain = withGuardsSettings(['--x'], home)
  expect(plain.flags[0]).toBe('--settings')
  expect(plain.flags[1]).toBe(quietInline())
  expect(plain.flags.slice(2)).toEqual(['--x'])
  runInstallGuards(install, [], { out: () => {}, err: () => {} })
  expect(withGuardsSettings(['--x'], home)).toEqual({
    flags: ['--settings', join(home, 'guards', 'main-launch.json'), '--x'],
  })
})

describe("the Mac app's own folder (app.talos.desktop): a session reads it, never writes it", () => {
  // The app keeps its git checkout and its update files here. A session that could write
  // .git/config, a hook or a ref there would get its code run by the updater (docs/SECURITY.md, updater trust).
  const appDir = join(userHome, 'Library', 'Application Support', 'app.talos.desktop')
  mkdirSync(join(appDir, 'checkout', '.git'), { recursive: true })

  test('the file tools: Write, Edit, MultiEdit and NotebookEdit, however the path is spelled', () => {
    const files = [
      join(appDir, 'checkout', '.git', 'config'),
      join(appDir, 'checkout', '.git', 'HEAD'),
      join(userHome, 'LIBRARY', 'application support', 'App.Talos.Desktop', 'checkout', '.git', 'config'),
    ]
    for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
      for (const f of files) {
        const input = tool === 'NotebookEdit' ? { notebook_path: f } : { file_path: f }
        expect(guardDecision({ tool_name: tool, tool_input: input }, cfg), `${tool} ${f}`).toBeDefined()
      }
  })

  test('shell commands that write there are refused: redirects, cp, mv, rm, tee, sed -i, an interpreter, git', () => {
    for (const c of [
      `echo x > "${appDir}/checkout/package.json"`,
      `echo x > "$HOME/Library/Application Support/app.talos.desktop/f"`,
      `rm "${appDir}/checkout/package.json"`,
      `git -C "${appDir}/checkout" config core.fsmonitor /tmp/evil`,
      `git -C "${appDir}/checkout" reset --hard abc123`,
      `git -C "${userHome}/library/application support/app.talos.desktop/checkout" config core.hooksPath /tmp/h`,
    ])
      expect(bash(c), c).toBeDefined()
  })
})

describe("the updater's working folder, <Talos home>/auto-update (the copied apply script bash runs, pending.json, check-now.json)", () => {
  const dir = join(home, 'auto-update')
  mkdirSync(dir, { recursive: true })
  test('shell writes are refused, reads are not', () => {
    for (const c of [`echo x > "${dir}/pending.json"`, 'echo x > $TALOS_APP_HOME/auto-update/check-now.json'])
      expect(bash(c), c).toBeDefined()
    for (const c of [`cat "${dir}/pending.json"`, `ls -la ${dir}`, `cp ${dir}/pending.json /tmp/p.json`])
      expect(bash(c), c).toBeUndefined()
  })
})

describe("more ways to write the app's folders: links, downloads, unpacking, cp -t, find, the data-volume spelling", () => {
  const appDir = join(userHome, 'Library', 'Application Support', 'app.talos.desktop')
  const dir = join(home, 'auto-update')
  test('refused (a tripwire, not a fence)', () => {
    for (const c of [
      `ln "${appDir}/checkout/.git/config" /tmp/hard-link`,
      `ln -s "${appDir}/checkout" /tmp/soft`,
      `cd "${appDir}/checkout" && curl -O https://example.com/x`,
      `cd ${dir} && wget https://example.com/x`,
      `tar -xf /tmp/x.tar -C ${dir}`,
      `find ${dir} -exec rm {} +`,
    ])
      expect(bash(c), c).toBeDefined()
    for (const c of [
      `tar -C "${appDir}" -czf /tmp/o.tgz .`,
      `find "${appDir}" -name x`,
      'curl -o /tmp/y https://example.com/x',
      'wget -O /tmp/y https://example.com/x',
    ])
      expect(bash(c), c).toBeUndefined()
  })
  test("macOS's other spelling of the same folder (/System/Volumes/Data) is the same folder", () => {
    const mac = buildGuardConfig({
      home: '/Users/alex/.config/talos/app',
      checkout,
      claudeHome,
      userHome: '/Users/alex',
    })
    const folder = '/Users/alex/Library/Application Support/app.talos.desktop'
    const data = `/System/Volumes/Data${folder}`
    const w = (file_path: string) => guardDecision({ tool_name: 'Write', tool_input: { file_path } }, mac)
    const b = (command: string) => guardDecision({ tool_name: 'Bash', tool_input: { command } }, mac)
    expect(w(`${folder}/checkout/.git/config`)).toBeDefined()
    expect(w(`${data}/checkout/.git/config`)).toBeDefined()
    expect(b(`echo x > "${data}/checkout/.git/config"`)).toBeDefined()
    expect(b(`rm -rf "${data}/checkout"`)).toBeDefined()
    expect(b(`cat "${data}/checkout/package.json"`)).toBeUndefined()
  })
})

describe('the own-window enrolment pins with no words compared, so no session runs it', () => {
  test('a session cannot launch own-window enrollment, including dynamically', () => {
    for (const cmd of [
      'talos-app enroll-own-window',
      'talos-app $a-own-window',
      'bash -c "talos-app $x"',
      'printf x | xargs talos-app',
      'talos-app >o $x',
      'find . -exec talos-app $y \\;',
    ])
      expect(bash(cmd), cmd).toBeDefined()
    expect(bash('talos-app search "$q"')).toBeUndefined()
  })
  test('the file that keeps it to one run is not removed or written', () => {
    expect(bash(`rm ${home}/own-window-used`)).toBeDefined()
    expect(bash('rm "$HOME/.config/talos/own-window-used"')).toBeDefined()
    expect(bash('cd ~/.config && rm talos/app/own-window-"used"')).toBeDefined()
    expect(bash('git add apps/bridge/src/own-window.ts apps/bridge/test/own-window.test.ts')).toBeUndefined()
    expect(write(join(home, 'own-window-used'))).toBeDefined()
    expect(HOME_NEVER).toContain('own-window-used')
    expect(HOME_WRITE_DENIED).toContain('own-window-used')
  })
})
