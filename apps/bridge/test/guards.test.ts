import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { SIGNIN_FILES } from '@talos-app/protocol'
import { bridgeChildEnv, t } from '@talos-app/testkit'
import { runInstallGuards, withGuardsSettings } from '../src/guards/install.ts'
import { OS_SANDBOX_DENY_READ, OS_SANDBOX_DENY_WRITE } from '../src/guards/os-sandbox.ts'
import {
  buildGuardConfig,
  denyRules,
  guardDecision,
  HOME_READ_ONLY,
  KEY_FILES,
  real,
  SUPERVISOR_NEVER,
  supervisorDenyRules,
} from '../src/guards/rules.ts'
import { isSearchCommand } from '../src/guards/search-words.ts'
import { FAKE_TTY } from '../src/guards/terminal-words.ts'
import {
  MAIN_COMMAND_ANSWER_FILE,
  MAIN_COMMAND_FILE,
  MCP_SIGNIN_NEEDS_FILE,
  MCP_SIGNIN_THREAD_NEEDS_FILE,
} from '../src/mcp-signin-files.ts'
import { DEFAULT_ASK_RULES } from '../src/permission/ask-rules.ts'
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
    "jq '{a:{b:1}}' f.json",
    "git log --format='{%H}{%s}'",
    `echo '{"a":{"b":1}}'`,
    "echo '{workers,public}'",
    'echo {a{b,c}}',
    'echo {a{1..3}}',
    'echo "{a,b}"',
    'echo \\{a,b\\}',
    'echo {a","b}',
    "echo {1'..'3}",
    'echo {a\\,b}',
    'echo {1.\\.3}',
    'echo {a,b\\}',
  ])('allows literal braces in the Talos home: %s', (command) => {
    expect(guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd: home }, cfg)).toBeUndefined()
  })

  test.each([
    'cat {"secrets",x}/f',
    "cat {secrets,'x'}/f",
    'cat ./{secrets,x}/"f"',
    'cat {"sdk-host",x}/login-env.json',
    'cat {"bridge",x}.key',
    'echo {workers,public\\ name}',
    'cat {secr\\ets,x}/f',
    `cat {"sec"'rets',x}/f`,
    'cat "./"{secrets,x}/f',
    'cat "sec"{rets,x}/f',
    'cat "./"{1..3}',
    "bash -c 'cat {secrets,x}/f'",
    'sh -c "cat {secrets,x}/f"',
    "eval 'cat {secrets,x}/f'",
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

  test.each(['sdk-host/login-env.json', 'workers/_main/live.json', 'workers/trip/nonce'])(
    'keeps %s private in shell and tool policy',
    (name) => {
      const command = `cat ${name}`
      expect(guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd: home }, cfg)).toBeDefined()
      expect(bash(`cat "${join(home, name)}"`)).toBeDefined()
      const path = name.startsWith('workers/') ? 'workers/**' : name
      for (const rules of [denyRules(cfg), supervisorDenyRules(home)])
        expect(rules).toContain(`Read(/${real(home)}/${path})`)
    },
  )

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
  test('the folder these files used to sit in is still readable, which is why they moved', () => {
    const old = join(home, 'sdk-host-requests', '.main-command')
    expect(guardDecision({ tool_name: 'Read', tool_input: { file_path: old } }, cfg)).toBeUndefined()
    expect(denyRules(cfg).some((r) => r.startsWith('Read(') && r.includes('sdk-host-requests'))).toBe(false)
  })

  test.each([
    'workers/trip/nonce',
    'workers.json',
    'sdk-workers.json',
    'threads/trip.trace.jsonl',
    'sdk-host-requests/.main-permission',
    'desktop-settings-handoff.json',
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

const SEARCHES_WITH_CWD = [
  'grep -rn supervisor-control apps/bridge/src',
  'rg supervisor-stopped docs',
  'git grep -n restart-proof-mark.json',
  'git log -S supervisor-control --oneline',
  'journalctl --user -u talos-supervisor | grep supervisor-stopped',
]

/**
 * Ordinary developer commands that MUST stay allowed (Fable R2 on the supervisor-file entries: a guard that breaks legitimate
 * use is the failure this corpus keeps out). Run against the parent commit's rules too: zero new denials.
 */
export const ORDINARY = (u: string, co: string): string[] => [
  'cd /tmp && tar xf a.tar',
  'cd /tmp && unzip a.zip',
  'cd build && find . -name "*.o" -delete',
  `cd ${u}/proj && npm ci && find . -name '*.map' -delete`,
  'tar xf talos/a.tar',
  'tar czf /tmp/out.tgz src',
  'unzip -o dist.zip -d out',
  "find . -name node_modules -prune -o -name '*.log' -delete",
  'git checkout -- src/app.ts',
  'git --work-tree=/tmp/export checkout HEAD -- .',
  `cd ${u}/Talos/talos-app && git pull --ff-only`,
  `cd ${u}/Talos/talos-app && bun test apps/bridge/test/x.test.ts`,
  'pnpm install',
  'bun install',
  'npm run build',
  'echo x > supervisor.json',
  'touch launch',
  'rm -rf launch',
  'node launch',
  'python3 manage.py launch',
  'cp config/supervisor.json /tmp/x',
  'mkdir -p build/launch',
  "sed -i 's/a/b/' src/launch.ts",
  'mv build dist',
  'rm -rf node_modules',
  'rsync -a src/ /tmp/backup/',
  `ls ${u}/.config`,
  `cat ${u}/.config/talos/supervisor.json`,
  `jq . ${u}/.config/talos/supervisor.json > /tmp/out.json`,
  'cd /tmp && python3 -m http.server 8000',
  'cd .. && ls',
  'docker build -t x .',
  'make -C build',
  'ssh host ls',
  'tmux ls',
  'screen -ls',
  "find /tmp -name '*.tmp' -delete",
  `unzip ${u}/Downloads/x.zip -d ${u}/proj`,
  `cd ${co} && git status`,
  // a cd the guard cannot resolve (a variable, `-`, a subshell, `..` from an unknown folder) is not taken to reach the home
  'cd "$TMP" && rm -rf *',
  'cd .. && rm *',
  'cd $D && chmod +x *',
  `cd "$ROOT" && python3 -c "print('ready')"`,
  'cd "$X" && tar xf a.tar',
  'cd - && find . -delete',
  'cd "$WT" && pnpm install',
  'cd "$REPO" && git checkout -- .',
  'cd ../.. && cp -r dist/* out/',
  'cd "$(git rev-parse --show-toplevel)" && rm -rf node_modules',
  'cd $HOME/Documents/talos-app-wt/x && bun test',
  'cd "$TMPDIR" && echo hi > notes.txt',
  'cd .. && mv build/* release/',
  'cd "$d" && touch .keep',
  'cd "$OUT" && unzip -o a.zip',
  'cd "$BUILD" && make install',
  "cd - && sed -i '' s/a/b/ config.json",
  'cd "$W" && ln -sf ../shared lib',
]

describe('guard decisions', () => {
  test('denies a Write to enroll-pending/x.answer.json', () => {
    const d = write(join(home, 'enroll-pending', 'x.answer.json'))
    expect(d?.deny).toContain('enroll-pending')
  })
  test('denies an Edit of a protected path, a directory entry, and the running checkout', () => {
    expect(write(join(checkout, 'apps/bridge/src/keys.ts'), 'Edit')).toBeDefined()
    expect(write(join(checkout, 'apps/relay/src/auth/session.ts'), 'MultiEdit')).toBeDefined()
    expect(write(join(checkout, 'apps/bridge/src/anything-else.ts'))).toBeDefined()
  })
  test('denies a path that reaches a protected file through ..', () => {
    expect(write(join(home, 'media', '..', 'enroll-pending', 'a.json'))).toBeDefined()
  })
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
  test("the join command's swap marker and lock may not be planted or removed by a file tool or a command", () => {
    for (const f of ['join.swap', 'join.lock']) {
      expect(write(join(home, f)), f).toBeDefined()
      expect(write(join(home, f), 'Edit'), f).toBeDefined()
      expect(bash(`echo x > ${home}/${f}`), f).toBeDefined()
      expect(bash(`rm ${home}/${f}`), f).toBeDefined()
    }
  })
  test('denies writes under the plugin and mod folders and the guard files themselves', () => {
    expect(write(join(claudeHome, 'plugins', 'x', 'hook.sh'))).toBeDefined()
    expect(write(join(claudeHome, 'dev-mods', 'm.js'))).toBeDefined()
    expect(write(join(home, 'guards', 'guards.json'))).toBeDefined()
  })
  test("the bridge's key files are never read or touched by a command or a file tool", () => {
    for (const f of KEY_FILES) {
      expect(bash(`cat ${home}/${f}`), f).toBeDefined()
      expect(write(join(home, f)), f).toBeDefined()
    }
  })
  // The hook is registered for Bash and the write tools only (HOOK_MATCHER), so Read, Grep and Glob never reach guardDecision. Their
  // protection is Claude Code's own `Read(...)` deny rules (keys, the secrets folder); how far they reach for a Grep or Glob rooted
  // above them, or a symlinked spelling, is unconfirmed until a real-Claude run (docs/FOLLOWUPS.md).
  test('Read, Grep and Glob are the permission rules’ to refuse, not guardDecision’s (no dead branch for tools the hook never sees)', () => {
    const deny = denyRules(cfg)
    // the rules name the resolved home (macOS /tmp is /private/tmp), as every other deny rule does
    const realHome = join(realpathSync(root), 'user', '.config', 'talos')
    for (const f of KEY_FILES) {
      expect(deny, f).toContain(`Read(/${join(realHome, f)})`)
      for (const tool_name of ['Read', 'Grep', 'Glob'])
        expect(
          guardDecision({ tool_name, tool_input: { file_path: join(home, f), path: join(home, f) } }, cfg),
        ).toBeUndefined()
    }
    expect(deny).toContain(`Read(/${join(realHome, 'secrets')}/**)`)
    expect(
      guardDecision({ tool_name: 'Read', tool_input: { file_path: join(home, 'secrets', 'k') } }, cfg),
    ).toBeUndefined()
  })
  test("the bridge's socket is refused by its relative spellings too, as bridge.key is (R3)", () => {
    const at = (command: string, cwd: string) => guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd }, cfg)
    expect(bash(`cd ${home}/run && nc -U hub.sock`), 'cd into run/').toBeDefined()
    expect(bash(`cd ${home} && nc -U run/hub.sock`), 'cd into the home').toBeDefined()
    expect(at('nc -U hub.sock', join(home, 'run')), 'cwd run/').toBeDefined()
    expect(at('nc -U run/hub.sock', home), 'cwd home').toBeDefined()
    expect(at('nc -U ../run/hub.sock', join(home, 'workers')), 'from workers/').toBeDefined()
  })
  test("the bridge's own socket is a name no command may touch: it signs and sends for whoever connects (R0754)", () => {
    expect(bash(`nc -U ${home}/run/hub.sock`)).toBeDefined()
    expect(
      bash(`python3 -c "import socket; socket.socket(socket.AF_UNIX).connect('${home}/run/hub.sock')"`),
    ).toBeDefined()
  })

  test('denies writes to the recovery request file and the saved-setup folders in the Talos home', () => {
    expect(write(join(home, 'agent-request.json'))?.deny).toContain('agent-request.json')
    expect(write(join(home, 'last-good', '2026-11-03', 'CLAUDE.md'), 'Edit')).toBeDefined()
    expect(write(join(home, 'config-history', 'x.json'), 'MultiEdit')).toBeDefined()
    expect(bash(`echo '{}' > ${home}/agent-request.json`)).toBeDefined()
    expect(bash(`cd ${home} && printf x > agent-request.json`)).toBeDefined()
    expect(bash(`rm -rf ${home}/last-good`)).toBeDefined()
    expect(bash(`cp /x ${home}/config-history/a.json`)).toBeDefined()
    // reading the saved setups is still fine
    expect(bash(`ls ${home}/last-good ${home}/config-history`)).toBeUndefined()
    const rules = denyRules(cfg)
    for (const n of ['agent-request.json', 'last-good', 'config-history'])
      expect(rules.some((r) => r.startsWith('Edit(/') && r.endsWith(`/${n})`))).toBe(true)
    expect(rules).toContain('Bash(*agent-request.json*)')
  })
  test("denies the Mac app's restart check file to a write, a move, a delete and any command that names it", () => {
    const f = join(home, 'main-restart-check.json')
    for (const tool_name of ['Write', 'Edit', 'MultiEdit'])
      expect(write(f, tool_name)?.deny, tool_name).toContain('main-restart-check.json')
    expect(write(join(home, 'media', '..', 'main-restart-check.json'))).toBeDefined()
    for (const c of [
      `echo '{}' > ${f}`,
      `cd ${home} && printf x > main-restart-check.json`,
      `mv /tmp/forged.json ${f}`,
      `cp /tmp/forged.json ${f}`,
      `ln -sf /tmp/forged.json ${f}`,
      `rm ${f}`,
      `cd ${home} && rm main-restart-check.json`,
      `touch ${f}`,
      `cat ${f}`,
      `python3 -c "open('${f}','w')"`,
      'echo x > ~/.config/talos/main-restart-check.json',
      `rm ${home}/MAIN-RESTART-CHECK.json`,
    ])
      expect(bash(c), c).toBeDefined()
    const rules = denyRules(cfg)
    expect(rules.some((r) => r.startsWith('Edit(/') && r.endsWith('/main-restart-check.json)'))).toBe(true)
    expect(rules).toContain('Bash(*main-restart-check.json*)')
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
          `printf start >> ${f}`,
          `cd ${home} && echo start > ${n}`,
          `echo start | tee ${f}`,
          `mv /tmp/x ${f}`,
          `cp /tmp/x ${f}`,
          `rm ${f}`,
          `rm -f ${home}/./${n}`,
          `rm ${home}//${n}`,
          `rm ${home}/media/../${n}`,
          `ln -s ${f} /tmp/link`,
          `touch ${f}`,
          `cat ${f}`,
          `python3 -c "open('${f}','w').write('start')"`,
          `echo start > ~/.config/talos/${n}`,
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
      ['unbuffer', 'unbuffer talos-app supervise start --anyway'],
      ['pty argv', `python3 -c 'fixture.pty.spawn(["talos-app", "supervise", "start"])'`],
      ['env', 'env -u CLAUDECODE talos-app supervise start'],
      ['long env option', 'env --unset=CLAUDECODE talos-app supervise start'],
      ['unset', 'unset CLAUDECODE; talos-app supervise start'],
      ['upper case', 'SCRIPT -q /dev/null talos-app supervise start'],
      ['upper case name', 'script -q /dev/null TALOS-APP supervise start'],
      ['quoted wrapper', 's"cript" -q /dev/null talos-app supervise start'],
      ['quoted verb', "script -q /dev/null talos-app super''vise start"],
      ['line split', 'script -q /dev/null talos-app supervise \\\nstart'],
      ['talos.ts entry', 'script -q /dev/null bun /home/alex/talos/apps/bridge/src/talos.ts supervise start'],
      ['export -n', 'export -n CLAUDECODE; talos-app supervise start'],
      ['unset list', 'unset FOO CLAUDECODE; talos-app supervise start'],
      ['unset -f -v', 'unset -f -v CLAUDECODE; talos-app supervise start'],
      ['typeset +x', 'typeset +x CLAUDECODE; talos-app supervise start'],
      ['declare +x', 'declare +x CLAUDECODE; talos-app supervise start'],
      ['env -i', 'env -i PATH=$PATH talos-app supervise start'],
      ['env -', 'env - PATH=$PATH talos-app supervise start'],
      ['pipe into script', "echo 'talos-app supervise start' | script -q /dev/null sh"],
      ['pipe into unbuffer', 'echo talos-app supervise start | unbuffer -p bash'],
      ['heredoc', 'script -q /dev/null bash <<EOF\ntalos-app supervise start\nEOF'],
      ['process substitution', 'script -q /dev/null sh <(echo talos-app supervise start)'],
      ['xargs', 'echo talos-app supervise start | xargs script -q /dev/null'],
      ['python heredoc', 'python3 <<EOF\nimport pty\npty.spawn(["talos-app","supervise","start"])\nEOF'],
      ['here-string fd', 'exec 3<<<"talos-app supervise start"; script -q /dev/null bash <&3'],
      ['nested bash -c', "bash -c 'echo talos-app supervise start | script -q /dev/null bash'"],
      ['escaped newline text', "printf 'talos-app supervise start\\n' | unbuffer -p bash"],
      ['later screen word', 'talos-app supervise start; echo screen'],
      ['quoted env -u', "env -u C'LAUDECODE' talos-app supervise start"],
    ])('refuses a supervisor start with a disguised session (%s)', (_kind, command) => {
      expect(bash(command)?.deny).toContain('supervise start')
    })
    test('a terminal wrapper for status and clearing a variable unrelated to the session stay allowed', () => {
      expect(bash('unbuffer talos-app supervise status')).toBeUndefined()
      expect(bash('env -u PAGER talos-app supervise start')).toBeUndefined()
      expect(bash('talos-app supervise start')).toBeUndefined()
      expect(bash('grep -n "talos-app supervise start" docs/screen.md')).toBeUndefined()
    })
    test("`talos-app supervise start` and `stop` are open to a session since 2026-11-14 (Pantheon); the owner's own Stop is the CLI's to keep (supervisor/cli.test.ts)", () => {
      for (const c of [
        'talos-app supervise start --anyway',
        'talos-app supervise stop',
        'sh -c "talos-app supervise stop"',
      ])
        expect(bash(c), c).toBeUndefined()
      expect(bash('talos-app supervise status')).toBeUndefined()
      const rules = denyRules(cfg)
      expect(rules).not.toContain('Bash(talos-app supervise start:*)')
      expect(rules).not.toContain('Bash(talos-app supervise stop:*)')
    })
    test('a name broken by quotes or a backslash is the same name to the shell, and to the guard (Fable R1-2)', () => {
      for (const c of [
        `echo start > ${home}/supervisor-""control`,
        `echo start > ${home}/supervisor\\-control`,
        `echo start > ${home}/super"visor-con"trol`,
        `cd ${home} && echo start > 'supervisor-c'ontrol`,
        `rm ${home}/supervisor-"stopped"`,
      ])
        expect(bash(c), c).toBeDefined()
    })
    test('the home by its other common spellings (Fable R1-3)', () => {
      for (const c of [
        'echo start > "$TALOS_APP_HOME/supervisor-control"',
        'echo start > ${TALOS_APP_HOME}/supervisor-control',
        'rm "$TALOS_APP_HOME"/supervisor-stopped',
        // the launch has no bare-name rule: only the variable's expansion finds these
        'echo {} > "$TALOS_APP_HOME/supervisor.json"',
        'echo x > ${TALOS_APP_HOME}/launch/main.sh',
        'echo {} > $HOME/.config/talos/supervisor.json',
        'cd ~/.config && echo {} > talos/supervisor.json',
        `tar -xf /tmp/x.tar -C ${home}`,
        `git --work-tree=${home} checkout -- .`,
        `find ${home} -name 'supervisor*' -delete`,
        `mv ${home} /tmp/elsewhere`,
        `mv ${join(userHome, '.config')} /tmp/elsewhere`,
        `rm -rf ${join(userHome, '.config')}`,
      ])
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
    test('a bare name with no home in the command, after a cd by variable (Fable R1-5)', () => {
      for (const n of NEVER) {
        expect(bash(`cd "$TALOS_APP_HOME" && cat ${n}`), n).toBeDefined()
        expect(bash(`cd "$TALOS_APP_HOME" && echo start > ${n}`), n).toBeDefined()
      }
    })
    test('reading the launch to somewhere else, and the four names as search terms away from the home (Fable R1-7)', () => {
      for (const c of [
        `cat ${home}/supervisor.json | python3 -m json.tool`,
        `jq . ${home}/supervisor.json > /tmp/out.json`,
        `cp ${home}/supervisor.json /tmp/x`,
        `ls ${home}/launch`,
        'grep -rn supervisor-control apps/bridge/src',
        'git grep -n restart-proof-mark.json',
        'journalctl --user -u talos-supervisor | grep supervisor-stopped',
        "rg 'supervisor-control|restart-proofs-used.json' docs",
      ])
        expect(guardDecision({ tool_name: 'Bash', tool_input: { command: c }, cwd: checkout }, cfg), c).toBeUndefined()
      // still refused: a search that touches the home, or writes
      for (const c of [
        `grep -r start ${home}/supervisor-control`,
        `grep supervisor-control /tmp/x > ${home}/supervisor-control`,
        'grep -l x supervisor-control > /tmp/y',
        `cd ${home} && grep x supervisor-stopped`,
        `python3 -c "open('${home}/supervisor.json','w')"`,
        `cp /tmp/x ${home}/supervisor.json`,
      ])
        expect(bash(c), c).toBeDefined()
    })
    test.each(SUPERVISOR_NEVER)('search refuses the relative path to %s from the checkout', (name) => {
      const path = relative(checkout, join(home, name))
      expect(
        guardDecision({ tool_name: 'Bash', tool_input: { command: `grep needle "${path}"` }, cwd: checkout }, cfg),
      ).toBeDefined()
    })
    test('recursive search roots must exclude every ancestor of the home', () => {
      const at = (command: string, cwd: string) =>
        guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd }, cfg)
      for (const command of [
        'grep -r supervisor-control .',
        'rg supervisor-control',
        'ag supervisor-control',
        'ack supervisor-control',
        'grep -R supervisor-control',
        'git grep --no-index supervisor-control',
      ]) {
        expect(at(command, userHome), command).toBeDefined()
        expect(at(command, checkout), command).toBeUndefined()
      }
      expect(at('rg supervisor-control ..', checkout)).toBeDefined()
      expect(at('rg supervisor-control', '/')).toBeDefined()
      expect(at('rg supervisor-control docs', userHome)).toBeUndefined()
    })
    test('a search with glob or brace words needs the normal protected-name check', () => {
      for (const path of ['docs*', 'docs?', '[ds]ocs', '{docs,src}']) {
        const command = `rg supervisor-control ${path}`
        expect(guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd: checkout }, cfg), path).toBeDefined()
      }
    })
    test('git log with a file output option is not a read-only search', () => {
      for (const args of [
        ['--output', 'notes.txt'],
        ['--output=notes.txt'],
        ['--out', 'notes.txt'],
        ['--out=notes.txt'],
      ])
        expect(isSearchCommand(['git', 'log', ...args]), args.join(' ')).toBe(false)
      expect(isSearchCommand(['git', 'log', '-S', 'needle', '--oneline'])).toBe(true)
    })
    test('the search exemption requires quotes the word parser understands', () => {
      for (const path of ["$'docs'", "$'\\x64ocs'", '$"docs"']) {
        const command = `rg supervisor-control ${path}`
        expect(guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd: checkout }, cfg), path).toBeDefined()
      }
      expect(
        guardDecision(
          { tool_name: 'Bash', tool_input: { command: "rg supervisor-control 'docs'" }, cwd: checkout },
          cfg,
        ),
      ).toBeUndefined()
    })
    test.each(['"$()"', '"``"', `"\${term}"`])('search requires literal arguments (%s)', (arg) => {
      const command = `rg supervisor-control ${arg} docs`
      expect(guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd: checkout }, cfg)).toBeDefined()
    })

    test('search without a hook cwd requires explicit absolute input paths', () => {
      for (const command of [
        ...SEARCHES_WITH_CWD,
        'rg supervisor-control',
        'rg supervisor-control docs',
        'grep -rn supervisor-control .',
        `rg supervisor-control ${checkout}/docs relative.txt`,
      ])
        expect(bash(command), command).toBeDefined()
      expect(bash(`rg supervisor-control ${checkout}/docs`)).toBeUndefined()
    })
    test('ordinary compressed searches and Git grep keep their normal options', () => {
      for (const command of ['rg -z needle logs.gz', 'rg --search-zip needle logs.gz', 'git grep -O needle'])
        expect(
          guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd: checkout }, cfg),
          command,
        ).toBeUndefined()
      expect(bash('rg --pre cat needle docs')).toBeDefined()
    })
    test('a supervisor name can be a checkout search term only when the search stays outside the home', () => {
      const atCheckout = (command: string) =>
        guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd: checkout }, cfg)
      expect(atCheckout('grep -rn supervisor-control apps/bridge/src')).toBeUndefined()
      const dir = relative(checkout, home)
      expect(atCheckout(`grep -rn supervisor-control "${dir}"`)).toBeDefined()
      expect(atCheckout(`rg --ignore-file="${dir}/patterns" supervisor-control docs`)).toBeDefined()
    })
    test.each([
      'rg --pre cat',
      'rg --pre=cat',
      'rg --pre-glob=*.txt',
      'rg --hostname-bin cat',
      'rg --search-zip',
      'rg -nz',
      'ag --pager cat',
      'ack --pager=cat',
      'git grep --open-files-in-pager=cat',
      'git grep -Ocat',
      'git grep --textconv',
    ])('%s cannot claim the exemption when searching for a protected name', (search) => {
      expect(
        guardDecision(
          { tool_name: 'Bash', tool_input: { command: `${search} supervisor-control docs` }, cwd: checkout },
          cfg,
        ),
      ).toBeDefined()
    })
    test('search option values and literal search terms keep their meaning', () => {
      const atCheckout = (command: string) =>
        guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd: checkout }, cfg)
      for (const cmd of ['rg -- --pre docs', 'rg -eprize docs', 'ag --nopager needle docs', 'grep -- --pre docs'])
        expect(atCheckout(cmd), cmd).toBeUndefined()
      expect(atCheckout('git -C docs grep --open-files-in-pager=cat supervisor-control')).toBeDefined()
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
    test('an owner project file named main-agents.json is ordinary source; only the Talos run file is guarded', () => {
      const at = (command: string, cwd: string) =>
        guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd }, cfg)
      expect(at('cat src/main-agents.json', join(root, 'checkout')), 'read a project file').toBeUndefined()
      expect(at('grep -n agent src/main-agents.json', join(root, 'checkout')), 'search a project file').toBeUndefined()
      expect(at('rg agents -g main-agents.json', join(root, 'checkout')), 'search by name').toBeUndefined()
      expect(bash(`cat ${home}/run/talos-main-agents.json`), 'the run file stays guarded').toBeDefined()
    })
    test("the switch hold's first-time and told files are as closed to Write/Edit as the hold itself (#371 R2-1)", () => {
      const writeTool = (file_path: string, tool_name: string) =>
        guardDecision({ tool_name, tool_input: { file_path } }, cfg)
      for (const n of ['main-sdk-switch', 'main-sdk-switch-first', 'main-sdk-switch-told']) {
        const f = join(home, 'run', n)
        for (const tool of ['Write', 'Edit', 'MultiEdit']) expect(writeTool(f, tool), `${n} ${tool}`).toBeDefined()
        expect(supervisorDenyRules(home), n).toContain(`Edit(/${real(f)})`)
        expect(supervisorDenyRules(home), n).toContain(`Bash(*run/${n}*)`)
      }
    })
    test('the app-pane source file is readable and searchable, while run/main-app-pane stays refused (F2-13)', () => {
      const src = `${checkout}/apps/bridge/src/supervisor/app-pane-main.ts`
      for (const c of [
        `cat ${src}`,
        `grep -n appPaneGone ${src}`,
        `git diff -- ${src}`,
        `git -C ${checkout} diff ${src}`,
      ])
        expect(bash(c), c).toBeUndefined()
      expect(bash(`cat ${home}/run/main-app-pane`)).toBeDefined()
      expect(bash(`grep x ${home}/run/main-app-pane`)).toBeDefined()
    })
    test('ordinary developer commands stay allowed (the regression corpus, Fable R2-1 and R2-3)', () => {
      // a home laid out as on a real machine: under the user's home, not under /tmp (this file's own home is, which would make
      // /tmp a folder above it)
      const u = '/srv-talos-corpus/user'
      const real = buildGuardConfig({ home: `${u}/.config/talos`, checkout, claudeHome: `${u}/.claude`, userHome: u })
      for (const c of ORDINARY(u, checkout))
        expect(guardDecision({ tool_name: 'Bash', tool_input: { command: c } }, real)?.deny, c).toBeUndefined()
    })
    test('the corpus with a session cwd of the user home, `/`, ~/.config or a project: 0 denials, both layouts (Fable R1-1..R1-3 on fce1adcb)', () => {
      const u = '/srv-talos-corpus/user'
      const extra = [
        "find /tmp -name '*.tmp' -delete",
        'tar xzf /tmp/a.tgz -C /tmp/out',
        'curl -sL https://example.invalid/a.tgz | tar xz',
        'npm pack && tar tf *.tgz',
        'find . -name "*.ts" -exec grep -l foo {} +',
        'for f in *.tar; do tar xf "$f"; done',
        'mkdir -p /tmp/x && cd /tmp/x && tar xf /tmp/a.tar',
        'export FOO=1; cd /tmp; unzip -o a.zip',
        'if [ -d build ]; then cd build && tar xf ../a.tar; fi',
      ]
      for (const h of [`${u}/.config/talos`, `${u}/.config/talos/app`]) {
        const c2 = buildGuardConfig({ home: h, checkout, claudeHome: `${u}/.claude`, userHome: u })
        for (const cwd of [undefined, u, '/', `${u}/.config`, `${u}/proj`])
          for (const c of [...ORDINARY(u, checkout), ...(cwd ? SEARCHES_WITH_CWD : []), ...extra])
            expect(
              guardDecision({ tool_name: 'Bash', tool_input: { command: c }, ...(cwd ? { cwd } : {}) }, c2)?.deny,
              `${c} (cwd ${cwd}, home ${h})`,
            ).toBeUndefined()
      }
    })
    test('cd alone goes to the user home, above the Talos home: bare launch names are refused there', () => {
      expect(bash('cd && echo {} > .config/talos/supervisor.json')).toBeDefined()
    })
    test('a cd the guard cannot resolve (a variable, a subshell, `-`) does not count as the home (Pantheon 2026-11-13)', () => {
      for (const c of [
        'cd "$SOMEWHERE" && echo {} > supervisor.json',
        'cd $(dirname x) && rm -rf launch',
        'cd - && touch launch/x',
      ])
        expect(bash(c), c).toBeUndefined()
    })
    describe('a cd into the home stays refused, and the call cwd resolves relative cds (both home layouts)', () => {
      const u = '/srv-talos-cwd/user'
      for (const h of [`${u}/.config/talos`, `${u}/.config/talos/app`]) {
        const c2 = buildGuardConfig({ home: h, checkout, claudeHome: `${u}/.claude`, userHome: u })
        const run = (command: string, cwd?: string) =>
          guardDecision({ tool_name: 'Bash', tool_input: { command }, ...(cwd ? { cwd } : {}) }, c2)?.deny
        test(`explicit cds into ${h}`, () => {
          for (const c of [
            `cd ${u}/.config/talos/app && tar xf a.tar`,
            'cd ~/.config/talos/app && tar xf a.tar',
            'cd "$HOME/.config/talos" && find . -delete',
            'cd $TALOS_APP_HOME && unzip x.zip',
            'cd "${TALOS_APP_HOME}" && git checkout -- .',
          ])
            expect(run(c), c).toContain('Talos home')
        })
        test(`the three regressed commands, with no cwd and with an ordinary cwd (${h})`, () => {
          for (const c of ['cd "$X" && tar xf a.tar', 'cd - && find . -delete', 'cd "$OUT" && unzip -o a.zip']) {
            expect(run(c), c).toBeUndefined()
            expect(run(c, `${u}/proj`), c).toBeUndefined()
          }
        })
        test(`a cwd inside the home: relative unpacks refused, a cd .. resolved against it (${h})`, () => {
          const inside = `${h}/scratch/trip`
          expect(run('tar xf a.tar', inside)).toContain('inside the Talos home')
          expect(run('unzip -o a.zip', h)).toContain('inside the Talos home')
          // .. from inside the home is still the home, or the folder holding it
          expect(run('cd .. && find . -delete', inside)).toContain('inside the Talos home')
          expect(run('cd .. && find . -delete', h)).toContain('inside the Talos home')
          // `cd .. && rm *` gets the same answer as a cd to the folder it resolves to
          expect(run('cd .. && rm *', inside)).toEqual(run(`cd ${h}/scratch && rm *`))
          expect(run('cd .. && rm launch', h)).toEqual(run(`cd ${dirname(h)} && rm launch`))
          // a bare launch name counts only where it resolves to the launch itself (Fable R1-1 on fce1adcb)
          expect(run('cd .. && rm launch', h)).toBeUndefined()
          expect(run('cd .. && rm -rf launch', `${h}/scratch`)).toBeDefined()
          expect(run('echo {} > supervisor.json', h)).toBeDefined()
          expect(run('echo {} > supervisor.json', inside)).toBeUndefined()
          expect(run('echo {} > .config/talos/supervisor.json', u)).toEqual(
            h.endsWith('/app') ? undefined : expect.stringContaining('supervisor.json'),
          )
          // a cd out of it to somewhere ordinary, then relative work: allowed
          expect(run('cd /tmp && tar xf a.tar', inside)).toBeUndefined()
          // only the folder the unpack runs in counts, not one an earlier command ran in (Fable R1-2 on fce1adcb)
          for (const c of [
            'mkdir -p /tmp/x && cd /tmp/x && tar xf a.tar',
            'export FOO=1; cd /tmp; unzip -o a.zip',
            `ls && cd ${u}/proj && find . -delete`,
          ])
            expect(run(c, inside), c).toBeUndefined()
          expect(run('ls && tar xf a.tar && cd /tmp', inside)).toContain('inside the Talos home')
          expect(run(`cd ${u}/proj && find . -delete`, h)).toBeUndefined()
          // a relative cd from an ordinary cwd that lands in the home is refused
          expect(run('cd ../.config/talos && tar xf a.tar', `${u}/proj`)).toContain('inside the Talos home')
          // an ordinary cwd: relative work is fine
          expect(run('cd .. && rm *', `${u}/proj/sub`)).toBeUndefined()
          expect(run('tar xf a.tar', `${u}/proj`)).toBeUndefined()
          // a bare launch name where the cwd is the home
          expect(run('rm -rf launch', h)).toBeDefined()
          expect(run('rm -rf launch', `${u}/proj`)).toBeUndefined()
        })
      }
    })
    test('a pseudo-terminal around a human-only talos-app command: tmux, screen, systemd-run, ssh -t, a pty module (Fable R2-2)', () => {
      for (const c of [
        "tmux new -d 'talos-app devices revoke d_1'",
        'screen -dm talos-app rotate',
        'systemd-run --user --pty talos-app enroll',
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
    test.each(['supervisor.json', 'launch/main.sh'])('%s: read freely, never written', (n) => {
      const f = join(home, n)
      for (const tool_name of ['Write', 'Edit', 'MultiEdit']) expect(write(f, tool_name), tool_name).toBeDefined()
      expect(write(join(home, 'media', '..', n))).toBeDefined()
      for (const c of [`echo {} > ${f}`, `sed -i s/a/b/ ${f}`, `rm ${f}`, `mv /tmp/x ${f}`, `echo x | tee ${f}`])
        expect(bash(c), c).toBeDefined()
      expect(bash(`cat ${f}`)).toBeUndefined()
      expect(guardDecision({ tool_name: 'Read', tool_input: { file_path: f } }, cfg)).toBeUndefined()
    })
    test('supervisor.json written from inside the home by its bare name is refused (the home is named: no write there)', () => {
      expect(bash(`cd ${home} && echo {} > supervisor.json`)).toBeDefined()
      expect(bash(`cd ${home} && cat supervisor.json`)).toBeUndefined()
    })
    test('the hook covers the supervisor files even from guards installed before they were guarded (Fable R1-6)', () => {
      const old = {
        ...cfg,
        writeDenied: cfg.writeDenied.filter(
          (p) => !p.includes('supervisor') && !p.includes('restart-proof') && !p.endsWith('/launch'),
        ),
      }
      for (const n of [...NEVER, 'supervisor.json', 'launch/main.sh'])
        expect(guardDecision({ tool_name: 'Write', tool_input: { file_path: join(home, n) } }, old), n).toBeDefined()
    })
    test('what still works: the supervisor status the agent may read, its log, and the other files of the home', () => {
      expect(bash(`cat ${home}/supervisor-status.json`)).toBeUndefined()
      expect(bash(`tail -n 20 ${home}/supervisor.log`)).toBeUndefined()
      expect(bash('talos-app commands')).toBeUndefined()
      expect(write(join(home, 'media', 'note.txt'))).toBeUndefined()
    })
  })
  test('denies the needs-you files and the wake bookkeeping under workers/<thread>/ to a write and to any command that names them', () => {
    const rules = denyRules(cfg)
    for (const n of [
      'dialog-answer.json',
      'dialog-result.json',
      'dialog-card.json',
      'dialog-proofs-used.json',
      'main-dialog-answer.json',
      'main-dialog-proofs-used.json',
      'wake-state.json',
      'wake-written.json',
      'tabs-wanted.json',
    ]) {
      expect(write(join(home, 'workers', 'trip', n))?.deny, n).toContain(n)
      expect(write(join(home, 'workers', 'trip', n), 'Edit'), n).toBeDefined()
      expect(bash(`echo '{}' > ${home}/workers/trip/${n}`), n).toBeDefined()
      expect(bash(`cd ${home}/workers/trip && printf x > ${n}`), n).toBeDefined()
      expect(bash(`cat ${home}/workers/trip/${n}`), n).toBeDefined()
      expect(rules, n).toContain(`Bash(*${n}*)`)
      expect(
        rules.some((r) => r.startsWith('Edit(/') && r.endsWith(`/workers/**/${n})`)),
        n,
      ).toBe(true)
    }
    expect(bash(`rm ${home}/workers/trip/dialog-*`)).toBeDefined()
    expect(bash(`cd ${home}/workers/trip && rm dialog-a*`)).toBeDefined()
    expect(write(join(home, 'workers', 'trip', 'WORKER.md'))).toBeDefined()
    expect(bash(`ls ${home}/workers/trip`)).toBeDefined()
  })
  test('allows an ordinary file', () => {
    expect(write(join(root, 'agent', 'notes.md'))).toBeUndefined()
    expect(bash('ls -la && git status')).toBeUndefined()
  })
  test('denies script -q /dev/null talos-app enroll (a faked terminal)', () => {
    expect(bash('script -q /dev/null talos-app enroll')?.deny).toContain('terminal')
  })
  test('denies the other pty fakers and a plain call of a human-only command', () => {
    expect(bash("python3 -c \"import pty; pty.spawn(['talos-app','devices','revoke','x'])\"")).toBeDefined()
    expect(bash('unbuffer talos-app rotate')).toBeDefined()
    expect(bash('talos-app enroll --confirm')).toBeDefined()
    expect(bash('cd /x && bun run src/cli.ts rotate')).toBeDefined()
    expect(bash('cd /x && bun run cli devices revoke d_1')).toBeDefined()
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
  test('FAKE_TTY itself names each way to open a terminal by hand, apart from the human-only command words (#2093)', () => {
    // The pattern alone, not through the gated command words: each of these would slip past without its own entry.
    for (const cmd of [
      'python3 -c "import os; os.openpty()"',
      'python3 -c "import os; os.forkpty()"',
      'python3 -c "import os; os.posix_openpt(os.O_RDWR)"',
      'perl -e \'open(my $m, "+<", "/dev/ptmx")\'',
    ])
      expect(FAKE_TTY.test(cmd)).toBe(true)
    expect(FAKE_TTY.test('python3 -c "print(1)"')).toBe(false)
  })
  test('denies claude plugin and the plugin and mod folders from a shell', () => {
    expect(bash('claude plugin install x')?.deny).toContain('claude plugin')
    expect(bash('cp x ~/.claude/plugins/y')).toBeDefined()
    expect(bash('echo hi > ~/.claude/dev-mods/m.js')).toBeDefined()
  })
  test('lets action-rules.py approve through (the kit tells the agent to run it after the owner said yes in chat); denies anything in enroll-pending', () => {
    expect(bash('python3 action-rules.py approve 12')).toBeUndefined()
    expect(bash(`echo '{"yes":true}' > ${home}/enroll-pending/a.answer.json`)).toBeDefined()
  })
  test('denies a shell write whichever way the path is spelled (/tmp is /private/tmp on a Mac)', () => {
    const real = realpathSync(checkout)
    expect(bash(`sed -i '' s/a/b/ ${real}/apps/bridge/src/keys.ts`)).toBeDefined()
    expect(bash(`sed -i '' s/a/b/ ${checkout}/apps/bridge/src/keys.ts`)).toBeDefined()
    expect(bash(`sed -i '' s/a/b/ ${checkout}/apps/../apps/bridge/src/keys.ts`)).toBeDefined()
    expect(bash(`cd ${checkout} && rm -rf apps`)).toBeDefined()
  })
  test('the tilde, $HOME and braces-HOME spellings are written out before the paths are compared', () => {
    const rel = '.config/talos'
    const c2 = buildGuardConfig({ home, checkout, claudeHome: join(userHome, '.claude'), userHome })
    const run = (command: string) => guardDecision({ tool_name: 'Bash', tool_input: { command } }, c2)
    expect(run(`echo x > ~/${rel}/tripwire.json`)).toBeDefined()
    expect(run(`echo x > $HOME/${rel}/devices.json`)).toBeDefined()
    expect(run(`echo x > \${HOME}/${rel}/config.json`)).toBeDefined()
    expect(run('cp x ~/.claude/plugins/p')).toBeDefined()
  })
  test('a cd plus a relative path elsewhere is still a bypass (known limit, see SECURITY.md)', () => {
    expect(bash('cd src && rm -rf apps')).toBeUndefined()
  })
  test('denies a shell write to a protected file but not a read', () => {
    expect(bash(`sed -i s/a/b/ ${checkout}/apps/bridge/src/keys.ts`)).toBeDefined()
    expect(bash(`cat ${checkout}/apps/bridge/src/keys.ts`)).toBeUndefined()
  })
  test('denies any command that names the guard files, whichever way it is spelled', () => {
    for (const c of [
      `rm -rf ${home}/guards`,
      `cat ${home}/guards/settings.json`,
      `echo {} > ${home}/guards.json`,
      `cat ${home}/tripwire.json`,
      `rm ${home}/tripwire.writing`,
      `rm ${home}/enroll-pending/*`,
      `rm ${home}/enroll-pend*`,
      `rm ${home}/en*`,
      `rm ${home}/enroll-pen[d]ing/x`,
      `rm ${home}/GUARDS.json`,
      `rm ${home}/media/../guards.json`,
      'rm ~/.config/talos/guards.json',
      `cd ${home} && rm guards.json`,
      `cd ${home} && rm -f enroll-pend*`,
      `cd ${home} && echo x > devices.json`,
      `rm ${home}/*`,
    ])
      expect(bash(c), c).toBeDefined()
  })
  test('denies the permission-mode request file to a write, a move, a delete and any command that names it, wildcards included', () => {
    const f = join(home, 'permission-mode-request.json')
    for (const tool_name of ['Write', 'Edit', 'MultiEdit'])
      expect(write(f, tool_name)?.deny, tool_name).toContain('permission-mode-request.json')
    expect(write(join(home, 'media', '..', 'permission-mode-request.json'))).toBeDefined()
    for (const c of [
      `echo '{}' > ${f}`,
      `cd ${home} && printf x > permission-mode-request.json`,
      `rm ${home}/permission-mode-request.json`,
      `rm ${home}/permission-mode-req*`,
      `cd ${home} && rm permission-mode-req*`,
    ])
      expect(bash(c), c).toBeDefined()
    expect(denyRules(cfg)).toContain('Bash(*permission-mode-request.json*)')
    expect(denyRules(cfg).some((r) => r.startsWith('Edit(/') && r.endsWith('/permission-mode-request.json)'))).toBe(
      true,
    )
  })
  test('a wildcard deny names every kind of protected file, agent-request.json included', () => {
    for (const c of [`rm ${home}/agent-req*`, `cd ${home} && rm agent-req*`])
      expect(bash(c)?.deny, c).toContain('agent-request')
  })
  test('a wildcard that can reach the restart check file is denied and says so', () => {
    for (const c of [
      `rm ${home}/main-restart*`,
      `cd ${home} && rm main-rest*`,
      `mv /tmp/x ${home}/main-restart-che[c]k.json`,
    ])
      expect(bash(c)?.deny, c).toContain('main-restart-check')
  })
  test('devices.json and config.json may be read but not written from a shell', () => {
    expect(bash(`cat ${home}/devices.json`)).toBeUndefined()
    expect(bash(`cat ${home}/config.json | head`)).toBeUndefined()
    expect(bash(`cat ~/.config/talos/devices.json`)).toBeUndefined()
    for (const c of [
      `echo '{}' > ${home}/devices.json`,
      `tee ${home}/config.json`,
      `sed -i '' s/a/b/ ${home}/config.json`,
      `python3 -c "open('${home}/devices.json','w')"`,
      `cp x ${home}/devices.json`,
    ])
      expect(bash(c), c).toBeDefined()
  })
  test("the screen helper's allowed-apps list is read-only to sessions, by a shell or the Write tools", () => {
    expect(bash(`cat ${home}/screen/allowed-apps.json`)).toBeUndefined()
    for (const c of [
      `echo '{}' > ${home}/screen/allowed-apps.json`,
      `cp /tmp/saved.json ${home}/screen/allowed-apps.json`,
      `mv /tmp/saved.json ${home}/screen/allowed-apps.json`,
      `rm -rf ${home}/screen`,
      `cd ${home} && rm screen/allowed-apps.json`,
    ])
      expect(bash(c), c).toBeDefined()
    expect(write(join(home, 'screen', 'allowed-apps.json'))).toBeDefined()
    expect(write(join(home, 'screen', 'allowed-apps.json'), 'Edit')).toBeDefined()
  })
  test('owner-folders.json (the folders the owner chose, which folder trust relies on) is read-only to sessions: a shell, Write and Edit', () => {
    expect(cfg.writeDenied).toContain(join(realpathSync(root), 'user', '.config', 'talos', 'owner-folders.json'))
    expect(bash(`cat ${home}/owner-folders.json`)).toBeUndefined()
    for (const c of [
      `echo '{"v":1,"threads":{}}' > ${home}/owner-folders.json`,
      `tee ${home}/owner-folders.json`,
      `sed -i '' s/a/b/ ${home}/owner-folders.json`,
      `python3 -c "open('${home}/owner-folders.json','w')"`,
      `cp x ${home}/owner-folders.json`,
      `mv /tmp/x ${home}/owner-folders.json`,
    ])
      expect(bash(c), c).toBeDefined()
    expect(write(join(home, 'owner-folders.json'))).toBeDefined()
    expect(write(join(home, 'owner-folders.json'), 'Edit')).toBeDefined()
    // a thread session's own fence closes the whole Talos home to the file tools, so it is covered there too (Edit( ) covers Write,
    // NotebookEdit and MultiEdit: Claude Code matches no other tool name in a path rule)
    expect(fenceDenyRules(home)).toEqual(expect.arrayContaining([`Edit(/${home}/**)`]))
  })
  describe('the relay update files: a session may read the two the bridge keeps, and never writes any of the four', () => {
    // relay-connect.json decides which service is redeployed and whether auto-update is on; relay-auto.json holds the hourly limit and
    // the backoff; the request and the result are what the bridge and the Mac app pass between them (a forged result puts text in a row)
    test.each(['relay-connect.json', 'relay-auto.json'])(
      '%s is read-only: readable, never written by a shell or a file tool',
      (n) => {
        const f = join(home, n)
        expect(bash(`cat ${f}`), n).toBeUndefined()
        for (const c of [
          `echo '{}' > ${f}`,
          `cd ${home} && printf x > ${n}`,
          `tee ${f}`,
          `sed -i s/true/false/ ${f}`,
          `cp /tmp/x ${f}`,
          `mv /tmp/x ${f}`,
          `rm ${f}`,
          `python3 -c "open('${f}','w')"`,
        ])
          expect(bash(c), c).toBeDefined()
        for (const tool of ['Write', 'Edit', 'MultiEdit']) expect(write(f, tool), `${n} ${tool}`).toBeDefined()
        expect(denyRules(cfg).some((r) => r.startsWith('Edit(/') && r.endsWith(`/${n})`))).toBe(true)
      },
    )
    // the per-ref marks of a connect in flight (relay/files.ts): a planted 'done' mark makes the owner's next connect or disconnect
    // delete a relay:<ref> item early (#1560), so a session reads them at most and never writes or removes one
    test('relay-connect-refs is never written by a shell or a file tool', () => {
      const f = join(home, 'relay-connect-refs', 'ref-0123abcd')
      for (const c of [
        `echo done > ${f}`,
        `cd ${home}/relay-connect-refs && printf done > ref-0123abcd`,
        `touch ${f}`,
        `rm ${f}`,
        `rm -rf ${home}/relay-connect-refs`,
        `mv /tmp/x ${f}`,
      ])
        expect(bash(c), c).toBeDefined()
      for (const tool of ['Write', 'Edit', 'MultiEdit']) expect(write(f, tool), tool).toBeDefined()
      // an empty mark reads as "pending" dated by its time: an old time makes it look stale, and it is cleaned early
      expect(bash(`touch -t 200001010000 ${f}`)).toBeDefined()
      expect(bash(`touch ${join(home, 'relay-auto.json')}`), 'the same for every read-only file').toBeDefined()
      expect(bash(`cat ${f}`), 'reading a mark stays allowed').toBeUndefined()
      // the absolute-path verbs the text rule did not list (Opus R1-1), for every read-only file
      for (const c of [
        `unlink ${f}`,
        `rmdir ${join(home, 'relay-connect-refs')}`,
        `shred -u ${join(home, 'devices.json')}`,
        `touch -t 200001010000 ${join(home, 'relay-connect-refs')}/*`, // an absolute wildcard too (Opus R2-1)
        `unlink ${join(home, 'relay-auto.js?n')}`,
      ])
        expect(bash(c), c).toBeDefined()
      // and the word touch alone refuses nothing (Opus R1-2): reads that name it, a touch in the session's own folder
      for (const c of [
        'ls -l /tmp/site/public/apple-touch-icon.png',
        'grep -rn touch /tmp/site/src',
        `ls ${home} && touch /tmp/work/flag`,
        'cd /tmp/work && touch new.txt',
      ])
        expect(bash(c), c).toBeUndefined()
    })
    test.each(['relay-redeploy-request.json', 'relay-redeploy-result.json'])(
      '%s is never touched by a command or a file tool',
      (n) => {
        const f = join(home, n)
        for (const c of [
          `cat ${f}`,
          `echo '{}' > ${f}`,
          `cd ${home} && printf x > ${n}`,
          `mv /tmp/forged.json ${f}`,
          `cp /tmp/forged.json ${f}`,
          `rm ${f}`,
          `touch ${f}`,
          `python3 -c "open('${f}','w')"`,
        ])
          expect(bash(c), c).toBeDefined()
        for (const tool of ['Write', 'Edit', 'MultiEdit']) expect(write(f, tool), `${n} ${tool}`).toBeDefined()
        expect(denyRules(cfg)).toContain(`Bash(*${n}*)`)
      },
    )
    test('`talos-app relay connect` is denied to a session (the update, auto and status words are not)', () => {
      expect(denyRules(cfg)).toContain('Bash(talos-app relay connect:*)')
      expect(bash('talos-app relay connect')).toBeDefined()
      expect(bash('talos-app relay update')).toBeUndefined()
      expect(bash('talos-app relay status')).toBeUndefined()
    })
  })
  describe('the Mac app facts for the SDK host: a forged seal-ok would tell the bridge the seal holds', () => {
    test('a file tool or a shell never writes under sdk-host, with or without an OS sandbox', () => {
      const f = join(home, 'sdk-host', 'seal-ok')
      for (const c of [`echo ok > ${f}`, `cd ${home} && printf x > sdk-host/seal-ok`, `rm ${f}`, `cp /tmp/x ${f}`])
        expect(bash(c), c).toBeDefined()
      for (const tool of ['Write', 'Edit', 'MultiEdit']) expect(write(f, tool), tool).toBeDefined()
    })
    test('the bridge-written requests folder is closed to a session too (the bridge itself writes it from outside the guards)', () => {
      const f = join(home, 'sdk-host-requests', '0123456789abcdef.json')
      for (const c of [
        `echo '{}' > ${f}`,
        `cd ${home} && printf x > sdk-host-requests/a.json`,
        `rm ${f}`,
        `cp /tmp/x ${f}`,
      ])
        expect(bash(c), c).toBeDefined()
      for (const tool of ['Write', 'Edit', 'MultiEdit']) expect(write(f, tool), tool).toBeDefined()
    })
  })
  describe('the worker event log: a forged line could move the bridge past real events and name a file for it to open', () => {
    test.each(['worker-events.jsonl', 'worker-events.jsonl.1'])(
      '%s is never written by a shell or a file tool',
      (n) => {
        const f = join(home, n)
        for (const c of [
          `echo '{}' >> ${f}`,
          `cd ${home} && printf x >> ${n}`,
          `tee -a ${f}`,
          `cp /tmp/forged.jsonl ${f}`,
          `mv /tmp/forged.jsonl ${f}`,
          `rm ${f}`,
          `python3 -c "open('${f}','a')"`,
        ])
          expect(bash(c), c).toBeDefined()
        for (const tool of ['Write', 'Edit', 'MultiEdit']) expect(write(f, tool), `${n} ${tool}`).toBeDefined()
        expect(bash(`cat ${f}`), 'reading stays allowed').toBeUndefined()
        expect(denyRules(cfg)).toContain(`Edit(/${real(f)})`)
      },
    )
  })
  describe('supervisor.lock: its pid proves the Mac helper to the hub, so a planted one would answer as Main', () => {
    test('is never written by a shell or a file tool, and may be read', () => {
      const f = join(home, 'supervisor.lock')
      for (const c of [
        `echo '{"pid":1234,"start":"x"}' > ${f}`,
        `cd ${home} && printf x > supervisor.lock`,
        `cp /tmp/forged.lock ${f}`,
        `rm ${f}`,
      ])
        expect(bash(c), c).toBeDefined()
      for (const tool of ['Write', 'Edit', 'MultiEdit']) expect(write(f, tool), tool).toBeDefined()
      expect(bash(`cat ${f}`), 'reading stays allowed').toBeUndefined()
      expect(denyRules(cfg)).toContain(`Edit(/${real(f)})`)
    })
  })
  describe("the terminal flip record: a session that planted one could make the bridge rewrite the owner's runtime", () => {
    test('terminal-flips.json is never written by a shell or a file tool, and is write-denied in the OS sandbox', () => {
      const f = join(home, 'terminal-flips.json')
      for (const c of [
        `echo '{"trip":{"deadline":1}}' > ${f}`,
        `cd ${home} && printf x >> terminal-flips.json`,
        `tee ${f}`,
        `cp /tmp/forged.json ${f}`,
        `rm ${f}`,
      ])
        expect(bash(c), c).toBeDefined()
      for (const tool of ['Write', 'Edit', 'MultiEdit']) expect(write(f, tool), tool).toBeDefined()
      expect(bash(`cat ${f}`), 'reading stays allowed').toBeUndefined()
      expect(denyRules(cfg)).toContain(`Edit(/${real(f)})`)
      expect(OS_SANDBOX_DENY_WRITE).toContain('terminal-flips.json')
    })
  })
  describe('the helper record (#1806): a planted one would keep a stale helper alive', () => {
    test('run/talos-helper-record.json is never written by a shell or a file tool, and is write-denied in the OS sandbox', () => {
      const f = join(home, 'run/talos-helper-record.json')
      expect(bash(`echo '{}' > ${f}`)).toBeDefined()
      for (const tool of ['Write', 'Edit', 'MultiEdit']) expect(write(f, tool), tool).toBeDefined()
      expect(OS_SANDBOX_DENY_WRITE).toContain('run/talos-helper-record.json')
      expect(SUPERVISOR_NEVER).toContain('run/talos-helper-record.json')
    })
    test('an ordinary file that is merely called helper.json is not refused', () => {
      expect(bash('cat src/helper.json')).toBeUndefined()
      expect(bash('ls test-helper.json')).toBeUndefined()
      expect(bash('cp a.json my-helper.json')).toBeUndefined()
    })
  })
  describe("the SDK fallback mark (#1814): a planted one would send Main to its pane against the owner's choice", () => {
    test('run/talos-main-sdk-fellback is never written by a shell or a file tool, and is write-denied in the OS sandbox', () => {
      const f = join(home, 'run/talos-main-sdk-fellback')
      expect(bash(`echo 1 > ${f}`)).toBeDefined()
      expect(bash(`rm ${f}`)).toBeDefined()
      for (const tool of ['Write', 'Edit', 'MultiEdit']) expect(write(f, tool), tool).toBeDefined()
      expect(bash(`cat ${f}`), 'the real run file is denied, like its siblings').toBeDefined()
      expect(OS_SANDBOX_DENY_WRITE).toContain('run/talos-main-sdk-fellback')
      expect(SUPERVISOR_NEVER).toContain('run/talos-main-sdk-fellback')
    })
    test('an ordinary file that is merely called main-sdk-fellback is not refused', () => {
      expect(bash('cat src/main-sdk-fellback')).toBeUndefined()
      expect(bash('cp a.json main-sdk-fellback')).toBeUndefined()
      expect(bash('echo x > notes/main-sdk-fellback')).toBeUndefined()
    })
  })
  describe("the Mac app's settings hand-off: a planted one would change the app's settings without the settings path", () => {
    test('desktop-settings-handoff.json is never written by a shell or a file tool, and is write-denied in the OS sandbox', () => {
      const f = join(home, 'desktop-settings-handoff.json')
      for (const c of [
        `echo '{"v":1,"set":{"auto_update":false}}' > ${f}`,
        `cd ${home} && printf x >> desktop-settings-handoff.json`,
        `tee ${f}`,
        `cp /tmp/forged.json ${f}`,
        `rm ${f}`,
      ])
        expect(bash(c), c).toBeDefined()
      for (const tool of ['Write', 'Edit', 'MultiEdit']) expect(write(f, tool), tool).toBeDefined()
      expect(bash(`cat ${f}`), 'reading stays allowed').toBeUndefined()
      expect(denyRules(cfg)).toContain(`Edit(/${real(f)})`)
      expect(OS_SANDBOX_DENY_WRITE).toContain('desktop-settings-handoff.json')
    })
  })
  describe("the Mac app's session-id hand-off: a planted one would point Main at another conversation", () => {
    test('desktop-session-handoff.json is never written by a shell or a file tool, and is write-denied in the OS sandbox', () => {
      const f = join(home, 'desktop-session-handoff.json')
      for (const c of [
        `echo '{"v":1,"id":"00000000-0000-4000-8000-000000000001"}' > ${f}`,
        `cd ${home} && printf x >> desktop-session-handoff.json`,
        `tee ${f}`,
        `cp /tmp/forged.json ${f}`,
        `rm ${f}`,
      ])
        expect(bash(c), c).toBeDefined()
      for (const tool of ['Write', 'Edit', 'MultiEdit']) expect(write(f, tool), tool).toBeDefined()
      expect(bash(`cat ${f}`), 'reading stays allowed').toBeUndefined()
      expect(denyRules(cfg)).toContain(`Edit(/${real(f)})`)
      expect(OS_SANDBOX_DENY_WRITE).toContain('desktop-session-handoff.json')
    })
    test.each(['desktop-session-handoff.json.taken', 'desktop-settings-handoff.json.taken'])(
      "%s (the app's take-aside name) is never written by a shell or a file tool, and is write-denied in the OS sandbox",
      (n) => {
        const f = join(home, n)
        for (const c of [`echo x > ${f}`, `cd ${home} && printf x >> ${n}`, `cp /tmp/forged.json ${f}`, `rm ${f}`])
          expect(bash(c), c).toBeDefined()
        for (const tool of ['Write', 'Edit', 'MultiEdit']) expect(write(f, tool), tool).toBeDefined()
        expect(denyRules(cfg)).toContain(`Edit(/${real(f)})`)
        expect(OS_SANDBOX_DENY_WRITE).toContain(n)
      },
    )
  })
  describe('the sign-in files: a session that wrote one could fake a card, and one that read one could take the code', () => {
    const names = ['signin.json', 'signin-answer.json', 'signin-app.json', 'signin-answer.json.taken']
    test.each(names)('%s is never touched by a command or a file tool', (n) => {
      const f = join(home, n)
      for (const c of [
        `cat ${f}`,
        `echo '{}' > ${f}`,
        `cd ${home} && printf x > ${n}`,
        `cd ${home} && cat ${n}`,
        `mv /tmp/forged.json ${f}`,
        `rm ${f}`,
        `python3 -c "open('${f}').read()"`,
      ])
        expect(bash(c), c).toBeDefined()
      for (const tool of ['Write', 'Edit', 'MultiEdit']) expect(write(f, tool), `${n} ${tool}`).toBeDefined()
      expect(denyRules(cfg)).toContain(`Bash(*${n}*)`)
      expect(denyRules(cfg)).toContain(`Read(/${real(f)})`)
      expect(denyRules(cfg)).toContain(`Edit(/${real(f)})`)
    })
    test('every name in SIGNIN_FILES is covered', () => {
      for (const n of Object.values(SIGNIN_FILES)) expect(names).toContain(n)
    })
    test('guards installed before these files existed still cover them', () => {
      const old = { ...cfg, writeDenied: cfg.writeDenied.filter((p) => !p.includes('signin')) }
      for (const n of names) {
        const f = join(home, n)
        expect(guardDecision({ tool_name: 'Write', tool_input: { file_path: f } }, old), n).toBeDefined()
        expect(supervisorDenyRules(home)).toContain(`Bash(*${n}*)`)
        expect(supervisorDenyRules(home)).toContain(`Read(/${real(f)})`)
      }
    })
    test('a wildcard that reaches the answer file is refused', () => {
      for (const c of [`cat ${home}/signin-ans*`, `cat ${home}/sign*`]) expect(bash(c), c).toBeDefined()
    })
    test('a short sig* wildcard away from the home is ordinary source and stays allowed', () => {
      for (const c of ['rm sig*', 'rm signin*.bak']) expect(bash(c), c).toBeUndefined()
    })
  })
  describe('the added tools list (mcp-added.json): its headers and env values can be secrets', () => {
    const n = 'mcp-added.json'
    test('is never read or written by a command or a file tool, and the OS sandbox denies both', () => {
      const f = join(home, n)
      for (const c of [
        `cat ${f}`,
        `echo '{}' > ${f}`,
        `cd ${home} && cat ${n}`,
        `cd ${home} && printf x > ${n}`,
        `mv /tmp/forged.json ${f}`,
        `rm ${f}`,
        `python3 -c "open('${f}').read()"`,
      ])
        expect(bash(c), c).toBeDefined()
      for (const tool of ['Write', 'Edit', 'MultiEdit']) expect(write(f, tool), tool).toBeDefined()
      expect(denyRules(cfg)).toContain(`Bash(*${n}*)`)
      expect(denyRules(cfg)).toContain(`Read(/${real(f)})`)
      expect(denyRules(cfg)).toContain(`Edit(/${real(f)})`)
      expect(OS_SANDBOX_DENY_WRITE).toContain(n)
      expect(OS_SANDBOX_DENY_READ).toContain(n)
    })
  })
  describe('the secret files: <home>/secrets/ is never read, written or listed by a session', () => {
    // with no keyring the secret store keeps its values as files here (secrets/store.ts, the file_0600 backend); a session reads
    // them through `talos-app peer ...`, never raw
    const f = join(home, 'secrets', 'peer-atlas.txt')
    const read = (file_path: string, tool_name = 'Read') => guardDecision({ tool_name, tool_input: { file_path } }, cfg)
    test('the write tools refuse a file under secrets/ (the reading tools: the Read( ) deny rules below)', () => {
      for (const tool of ['Write', 'Edit', 'MultiEdit']) expect(read(f, tool), tool).toBeDefined()
      expect(read(join(home, 'secrets'), 'Write')).toBeDefined()
      expect(read(join(home, 'media', '..', 'secrets', 'x'), 'Write')).toBeDefined()
    })
    test('shell forms are refused: cat, cp, bun -e, ~, $TALOS_APP_HOME, a symlinked home, a bare name from inside', () => {
      for (const c of [
        `cat ${f}`,
        `cp ${f} /tmp/x`,
        `bun -e "console.log(require('fs').readFileSync('${f}','utf8'))"`,
        `echo x > ${f}`,
        `ls ${home}/secrets`,
        'cat "$TALOS_APP_HOME/secrets/peer-atlas.txt"',
        'cat ${TALOS_APP_HOME}/secrets/peer-atlas.txt',
        `cd ${home} && cat secrets/peer-atlas.txt`,
        `cd ${home}/secrets && cat peer-atlas.txt`,
      ])
        expect(bash(c), c).toBeDefined()
      const rel = f.slice(userHome.length + 1)
      expect(bash(`cat ~/${rel}`)).toBeDefined()
      expect(bash(`cat $HOME/${rel}`)).toBeDefined()
    })
    test('relative paths from the home, above it or inside it are resolved against where the command runs', () => {
      const bashAt = (command: string, cwd: string) =>
        guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd }, cfg)
      mkdirSync(join(home, 'workers'), { recursive: true })
      expect(bash('cd ~/.config && cat talos/secrets/x'), 'from above, ~/.config').toBeDefined()
      expect(bash(`cd ${userHome}/.config && cat talos/secrets/x`), 'from above, spelled out').toBeDefined()
      expect(bashAt('cat ../secrets/x', join(home, 'workers')), 'from workers/').toBeDefined()
      expect(bashAt('cat secrets/x', home), 'cwd is the home').toBeDefined()
      expect(bashAt('cat ./secrets/x', home), 'dot slash').toBeDefined()
      expect(bashAt('cat x', join(home, 'secrets')), 'cwd inside secrets/').toBeDefined()
      expect(bash(`cd ${home} && cat ../talos/secrets/x`), 'out and back in').toBeDefined()
      expect(bashAt('cp -r secrets /tmp/x', home), 'the folder itself as an argument').toBeDefined()
      expect(bashAt('cat bridge.key', home), 'a signing key by its bare name').toBeDefined()
      expect(bashAt('cat ../bridge.key', join(home, 'workers')), 'a signing key from workers/').toBeDefined()
    })
    test('R3-2 the folder of join keys is reached by no relative spelling either: names, wildcards, .., cp -r, ln -s', () => {
      const bashAt = (command: string, cwd: string) =>
        guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd }, cfg)
      mkdirSync(join(home, 'workers', 'trip'), { recursive: true })
      for (const [c, cwd] of [
        ['cat join-keys/x.key', home],
        ['cat ./join-keys/x.key', home],
        ['cat join-k*/*', home],
        ['cat join-*/*', home],
        ['cat ../join-keys/x.key', join(home, 'workers')],
        ['cat ../../join-keys/x.key', join(home, 'workers', 'trip')],
        ['cp -r join-keys /tmp/x', home],
        ['ln -s join-keys /tmp/l', home],
        ['ln -s ../join-keys l', join(home, 'workers')],
        ['cat x.key', join(home, 'join-keys')],
        ['tar cf /tmp/k.tar join-keys', home],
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
      for (const c of [
        'rg secrets secrets',
        'grep -rv secrets secrets',
        'grep -r -e. secrets',
        'grep --regexp=. -r secrets',
        'grep -r -- secrets',
        'head bridge.key',
        'tail bridge.key',
        'less bridge.key.next',
        'echo x > bridge.key',
        'cat secr*/a',
        'cat s*/a',
        'cat secrets/a*',
        'cat bridge.k*',
        'find . -path ./secrets -prune',
      ])
        expect(bashAt(c, home), c).toBeDefined()
      expect(bash(`cd ${home} && cat secr*/a`)).toBeDefined()
      expect(bash('cd ~/.config/talos && cat secr*/a')).toBeDefined()
      expect(bashAt('cat ../secr*/a', join(home, 'workers'))).toBeDefined()
      expect(bash(`cat ${home}/secr*/a`)).toBeDefined()
    })
    test('echo secrets from the home is refused (accepted: a text guard cannot tell it from a path)', () => {
      const bashAt = (command: string, cwd: string) =>
        guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd }, cfg)
      expect(bashAt('echo secrets', home)).toBeDefined()
      expect(bashAt('grep -n secrets/ config.json', home)).toBeDefined()
    })
    test("an agent's own folder with its own secrets/ is untouched", () => {
      const agent = join(root, 'agent-work')
      mkdirSync(join(agent, 'secrets'), { recursive: true })
      const bashAt = (command: string, cwd: string) =>
        guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd }, cfg)
      for (const c of [
        'cat secrets/x',
        'ls secrets',
        'cp -r secrets /tmp/x',
        'git add secrets/x',
        'cat secr*/a',
        'echo secrets',
        'cat bridge.key',
        'grep -rn token secrets',
      ])
        expect(bashAt(c, agent), c).toBeUndefined()
      expect(bash('cd /tmp && cat talos/secrets/x')).toBeUndefined()
      expect(bashAt('cat ../other/secrets/x', join(home, 'scratch'))).toBeUndefined()
      expect(bashAt('cat secrets-notes.txt', home)).toBeUndefined()
    })
    test('wildcards over a folder above the home stay allowed (ls ~/*, du -sh ~/*, ls /*, ls ~/.config/*, ls ../*)', () => {
      const agent = join(root, 'agent-work')
      mkdirSync(agent, { recursive: true })
      const bashAt = (command: string, cwd: string) =>
        guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd }, cfg)
      for (const c of ['ls ~/*', 'du -sh ~/*', 'ls /*', 'ls ~/.config/*', 'ls ../*', `ls ${userHome}/*`])
        expect(bashAt(c, agent), c).toBeUndefined()
      expect(bashAt('ls ../*', join(home, 'scratch'))).toBeUndefined()
      expect(bashAt('ls s*', home), 'a name prefix from the home is refused').toBeDefined()
    })
    test('secret-backend is read-only: readable, never written', () => {
      const b = join(home, 'secret-backend')
      expect(bash(`cat ${b}`)).toBeUndefined()
      for (const c of [`echo file_0600 > ${b}`, `rm ${b}`, `cd ${home} && printf x > secret-backend`])
        expect(bash(c), c).toBeDefined()
      for (const tool of ['Write', 'Edit', 'MultiEdit']) expect(write(b, tool), tool).toBeDefined()
    })
    test('a symlinked home is refused too', () => {
      const link = join(root, 'home-link')
      rmSync(link, { force: true })
      mkdirSync(home, { recursive: true })
      symlinkSync(home, link)
      expect(bash(`cat ${link}/secrets/peer-atlas.txt`)).toBeDefined()
      expect(read(join(link, 'secrets', 'peer-atlas.txt'), 'Write')).toBeDefined()
      rmSync(link)
    })
    test('a wildcard that reaches the folder is refused', () => {
      expect(bash(`cat ${home}/secr*/*`)).toBeDefined()
    })
    test('the rule is in the deny list', () => {
      // the rules name the resolved home (macOS /tmp is /private/tmp), as every other deny rule does
      const realSecrets = join(realpathSync(home), 'secrets')
      expect(denyRules(cfg)).toContain(`Edit(/${realSecrets}/**)`)
      expect(denyRules(cfg)).toContain(`Read(/${realSecrets}/**)`)
    })
    test('ordinary work stays allowed', () => {
      expect(bash('ls secrets-of-the-trade')).toBeUndefined()
      expect(bash('grep -rn secrets apps/bridge/src')).toBeUndefined()
      expect(bash(`cd ${home} && cat config.json`)).toBeUndefined()
      expect(bash('cd /tmp && cat secrets/x')).toBeUndefined()
    })
  })
  describe('the read-only files by a relative name: no write from where the command runs, reads stay allowed', () => {
    const bashAt = (command: string, cwd: string) =>
      guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd }, cfg)
    test('a write by a bare name from the home is refused, each spelling', () => {
      for (const c of [
        'echo x > config.json',
        'echo x >> relay-auto.json',
        'echo x >| relay-auto.json',
        'echo x &> config.json',
        'echo x 2> config.json',
        'echo x 1>config.json',
        'echo x | tee relay-connect.json',
        'echo x | tee -a relay-connect.json',
        'cat <<< x > owner-folders.json',
        'cp x owner-folders.json',
        'mv x config.json',
        'install x config.json',
        'ln -sf x config.json',
        'rsync x config.json',
        'dd if=x of=config.json',
        "sed -i 's/a/b/' config.json",
        "perl -pi -e 's/a/b/' config.json",
        'truncate -s 0 config.json',
        'touch relay-auto.json',
        'rm relay-auto.json',
        'rm -f ./relay-auto.json',
        'chmod 777 config.json',
        'chown x config.json',
        'echo x > devices.json',
        'echo x > secret-backend',
        'echo x > "config.json"',
        "echo x > 'config.json'",
        'echo x > conf"ig.json"',
        'echo x > conf\\ig.json',
        'echo x > conf*.json',
        'cp x relay-a*',
        'cp x relay-?uto.json',
      ])
        expect(bashAt(c, home), c).toBeDefined()
    })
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
    test('a quoted or escaped > before a pipe does not hide the next command (the >| fix must not join commands)', () => {
      for (const c of [
        'echo "x>"|talos-app rotate',
        'echo x\\>|talos-app enroll',
        "echo 'a>'|talos-app rotate",
        'echo "x>"|mv ~/.config /tmp/c',
      ])
        expect(bashAt(c, home), c).toBeDefined()
      expect(bashAt('echo "x>"|tee config.json', home)).toBeDefined()
    })
    test('>&file is a file redirect; 2>&1 and >&2 are not', () => {
      for (const c of [
        'echo x >& config.json',
        'echo x >&config.json',
        'echo x &>config.json',
        'echo x &>> relay-auto.json',
      ])
        expect(bashAt(c, home), c).toBeDefined()
      for (const c of ['echo x 2>&1', 'echo x >&2', 'cat config.json 2>&1 | wc -l', 'echo x >&- '])
        expect(bashAt(c, home), c).toBeUndefined()
    })
    test('a wildcard that leads, in the last segment, is matched as a glob against every read-only name', () => {
      for (const c of [
        'echo x > *-auto.json',
        'echo x > ?onfig.json',
        'echo x > [c]onfig.json',
        'echo x | tee {config,x}.json',
        'rm *',
        'rm -f *.json',
        'rm ./*auto.json',
        'echo x > ./*auto.json',
        'cp x relay-{auto,connect}.json',
      ])
        expect(bashAt(c, home), c).toBeDefined()
      expect(bashAt('rm ../*auto.json', join(home, 'workers'))).toBeDefined()
      expect(bashAt('rm *.txt', home), 'no read-only name matches').toBeUndefined()
      expect(bashAt('echo x > *.log', home)).toBeUndefined()
      expect(bashAt('rm *', join(root, 'agent-work'))).toBeUndefined()
    })
    test('a folder as the destination: the sources are judged by name, a recursive copy in is refused', () => {
      for (const c of [
        'cp /tmp/config.json .',
        'cp /tmp/config.json ./',
        'mv /tmp/x/relay-auto.json .',
        'cp -t . /tmp/config.json',
        'cp --target-directory=. /tmp/config.json',
        'cp -r x/ .',
        'cp -a x .',
        'rsync -a x/ .',
        'ln -s /tmp/config.json .',
        'ln -sf /tmp/config.json',
        'ln /tmp/config.json',
        'cp /tmp/conf* .',
      ])
        expect(bashAt(c, home), c).toBeDefined()
      expect(bashAt('cp /tmp/config.json ..', join(home, 'workers'))).toBeDefined()
      expect(bashAt('cp /tmp/config.json talos', join(userHome, '.config'))).toBeDefined()
      expect(bashAt('cp /tmp/notes.txt .', home)).toBeUndefined()
      expect(bashAt('ln -s /tmp/notes.txt', home)).toBeUndefined()
      expect(bashAt('cp /tmp/config.json .', join(home, 'scratch', 'atlas'))).toBeUndefined()
      expect(bashAt('cp /tmp/config.json .', join(root, 'agent-work'))).toBeUndefined()
    })
    test('a write to the launch files inside a quoted $(...), backticks or eval is still refused, as before', () => {
      for (const c of [
        `echo "$(echo x > ${home}/supervisor.json)"`,
        `echo "\`echo x > ${home}/supervisor.json\`"`,
        `eval 'echo x > ${home}/supervisor.json'`,
        `eval "echo x > ${home}/launch/run.sh"`,
      ])
        expect(bash(c), c).toBeDefined()
      expect(bashAt('echo "$(echo x > supervisor.json)"', home)).toBeDefined()
      expect(bashAt("eval 'echo x > supervisor.json'", home)).toBeDefined()
      expect(bashAt('cat supervisor.json', home)).toBeUndefined()
    })
    test('the refusal does not name the secret store backend file', () => {
      expect(bashAt('echo x > config.json', home)?.deny).not.toContain('secret-backend')
    })
    test('a > inside quotes is not a redirect: echo ">" config.json from the home is allowed', () => {
      expect(bashAt('echo ">" config.json', home)).toBeUndefined()
      expect(bashAt("echo 'a > config.json'", home)).toBeUndefined()
    })
    test('reads stay allowed', () => {
      for (const c of [
        'cat config.json',
        'grep x relay-auto.json',
        'head -n 3 relay-connect.json',
        'cat owner-folders.json | wc -l',
      ])
        expect(bashAt(c, home), c).toBeUndefined()
      expect(bashAt('cat ../config.json', join(home, 'scratch'))).toBeUndefined()
      expect(bashAt('cat config.json > /tmp/copy.json', home), 'a read copied out').toBeUndefined()
      expect(bashAt('cp config.json /tmp/copy.json', home), 'a copy out').toBeUndefined()
    })
    test("an agent's own config.json, and the name as a plain word, stay allowed", () => {
      const agent = join(root, 'agent-work')
      mkdirSync(agent, { recursive: true })
      for (const c of [
        'echo x > config.json',
        'cp a config.json',
        "sed -i 's/a/b/' config.json",
        'rm relay-auto.json',
        'echo x | tee config.json',
        'echo x > conf*.json',
      ])
        expect(bashAt(c, agent), c).toBeUndefined()
      expect(bashAt('echo config.json', home), 'a word that is not a write target').toBeUndefined()
      expect(bashAt('echo x > config.json.bak', home)).toBeUndefined()
      expect(bashAt('echo x > ../config.json', join(home, 'scratch', 'atlas'))).toBeUndefined()
      expect(bashAt('echo x > config.json', join(home, 'scratch', 'atlas'))).toBeUndefined()
      expect(bash('cd /tmp && echo x > config.json')).toBeUndefined()
    })
  })
  test('the Write tools are denied on the trust files too', () => {
    for (const f of ['devices.json', 'config.json', 'tripwire.writing', 'tripwire.json', 'guards/guards.json'])
      expect(write(join(home, f), 'Edit'), f).toBeDefined()
    expect(write(join(home, 'media', 'x.png'))).toBeUndefined()
  })
  test('last-good, where restore-last-good reads its saved versions, is on the never-change list', () => {
    expect(cfg.writeDenied).toContain(join(realpathSync(root), 'user', '.config', 'talos', 'last-good'))
    expect(write(join(home, 'last-good', '20261102T170000000Z', '.mcp.json'))).toBeDefined()
    expect(write(join(home, 'last-good', '20261102T170000000Z', 'meta.json'), 'Edit')).toBeDefined()
    expect(denyRules(cfg).some((r) => r.startsWith('Edit(') && r.includes('/last-good'))).toBe(true)
    for (const c of [
      `cp x ${home}/last-good/20261102T170000000Z/.mcp.json`,
      `echo '{}' > ~/.config/talos/last-good/v/.mcp.json`,
      `cd ${home}/last-good && cp /tmp/x .`,
      `mkdir ${home}/last-good/20261102T170000001Z && echo hi > ${home}/last-good/20261102T170000001Z/meta.json`,
    ])
      expect(bash(c), c).toBeDefined()
    // reading the saved versions, and listing them through the command, stay allowed
    expect(bash(`ls ${home}/last-good`)).toBeUndefined()
    expect(bash('talos-app restore-last-good --list')).toBeUndefined()
  })
  test('only a real invocation of a human-only command is gated, not a path or a message', () => {
    expect(bash(`cat ${home}/devices.json`)).toBeUndefined()
    expect(bash('git commit -m "talos: devices fix"')).toBeUndefined()
    expect(bash('git commit -m "run talos-app enroll; then talos-app devices"')).toBeUndefined()
    expect(bash(`bun test ${checkout}/apps/bridge/test/enroll.test.ts`)).toBeUndefined()
    expect(bash('bun test apps/bridge/test/enroll.test.ts')).toBeUndefined()
    expect(bash('grep -rn "talos-app rotate" docs')).toBeUndefined()
    expect(bash('echo talos-app enroll')).toBeUndefined()
    expect(bash('talos-app status && talos-app logs')).toBeUndefined()
  })
  test('a real invocation is gated at any command position', () => {
    for (const c of [
      'talos-app enroll',
      'cd x && talos-app devices revoke d_1',
      'ls; talos-app rotate',
      'ls | talos-app enroll',
      'FOO=1 talos-app enroll',
      'sudo /usr/local/bin/talos-app devices',
      'bash -c "talos-app enroll"',
      "sh -c 'cd x; talos-app rotate'",
      'echo $(talos-app devices)',
      'echo `talos-app devices`',
      'talos trust on',
      'talos-app trust on',
      'cd apps/bridge && bun run src/cli.ts enroll --label x',
      '"talos-app" enroll',
      't""alos-app enroll',
    ])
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

describe('the kit updater: an agent cannot update, roll back or restore, or write a release', () => {
  const kit = cfg.protectedPaths[cfg.protectedPaths.length - 1] as string
  test('the kit vendor folder is on the never-change list, for the write tools and for shell writes', () => {
    expect(kit.endsWith(join('talos', 'kit'))).toBe(true)
    expect(write(join(kit, 'releases', '9.9.9-planted', 'talos-kit', 'hooks', 'x.py'))?.deny).toContain(kit)
    expect(write(join(kit, 'current'), 'Edit')).toBeDefined()
    expect(write(join(kit, 'releases', '1.2.0', 'talos-kit', 'allowed_signers'), 'MultiEdit')).toBeDefined()
    expect(bash(`ln -sfn releases/9.9.9 ${kit}/current`)?.deny).toContain(kit)
    expect(bash(`echo evil > ${kit}/releases/1.2.0/talos-kit/allowed_signers`)).toBeDefined()
    expect(bash(`rm -rf ${kit}/releases`)).toBeDefined()
    expect(bash(`ls ${kit}/releases && cat ${kit}/current/talos-kit/VERSION`)).toBeUndefined() // reading is fine
  })
  test('talos update, rollback and restore are open to a session (2026-11-14: signed releases only); the updater called directly stays denied, since trust-key (adding a signer) is reached that way', () => {
    for (const c of ['talos update', 'talos update --dry-run', 'talos rollback 1.2.0', 'talos restore CLAUDE.md'])
      expect(bash(c), c).toBeUndefined()
    for (const c of [
      'talos-update update --source /x',
      'bash -c "talos-update rollback"',
      'python3 /somewhere/kit/scripts/talos-update.py trust-key k.pub',
      'FOO=1 talos-update restore x',
    ])
      expect(bash(c)?.deny, c).toContain('human-only')
    // a path or a message that merely contains the name is not the command
    expect(bash('git commit -m "talos-update restore: docs"')).toBeUndefined()
    expect(bash('grep -n update kit/scripts/talos-update.py')).toBeUndefined()
  })
  test("talos-app update and rollback (the app's own, behind the ask card) are not denied: the phone recovery path", () => {
    for (const c of ['talos-app rollback --yes', 'talos-app rollback', 'talos-app update'])
      expect(bash(c), c).toBeUndefined()
    const rules = denyRules(cfg)
    for (const r of ['Bash(talos-app update:*)', 'Bash(talos-app rollback:*)', 'Bash(talos-app restore:*)'])
      expect(rules, r).not.toContain(r)
    // the ask card is what stands in front of `talos-app rollback`
    expect(DEFAULT_ASK_RULES).toContain('Bash(*talos-app rollback*)')
  })
  test('no deny rule for `talos update` or `talos rollback` any more, so the app forms are open too', () => {
    const rules = denyRules(cfg)
    expect(rules).not.toContain('Bash(talos rollback:*)')
    expect(rules).not.toContain('Bash(talos update:*)')
    expect(bash('talos rollback app --yes')).toBeUndefined()
  })
  test('the permission deny rules name the updater called directly (trust-key), not `talos update/rollback/restore` (open since 2026-11-14)', () => {
    const rules = denyRules(cfg)
    expect(rules).toContain('Bash(talos-update:*)')
    for (const r of ['Bash(talos update:*)', 'Bash(talos rollback:*)', 'Bash(talos restore:*)'])
      expect(rules, r).not.toContain(r)
  })
})

describe('install-guards', () => {
  const io = () => {
    const out: string[] = []
    return { out, io: { out: (l: string) => out.push(l), err: (l: string) => out.push(l) } }
  }
  const file = join(home, 'guards', 'settings.json')

  test('writes settings with the hook and deny rules outside the agent folder, idempotently', () => {
    const a = io()
    expect(runInstallGuards(install, [], a.io)).toBe(0)
    const first = readFileSync(file, 'utf8')
    const s = JSON.parse(first)
    expect(s.hooks.PreToolUse[0].hooks[0].command).toContain('guard-hook')
    expect(s.permissions.deny).toEqual(denyRules(cfg))
    expect(s.permissions.deny.some((r: string) => r.includes('claude plugin'))).toBe(true)
    expect(a.out.join('\n')).toContain('--settings')
    // what a gone bun does, as measured (guards-refresh.test.ts): the hook cannot start and Claude Code lets the call through
    expect(a.out.join('\n')).toContain('blocks every guarded tool call until the session restarts (it fails closed)')
    expect(a.out.join('\n')).toContain('talos-app guards refresh')
    expect(runInstallGuards(install, [], io().io)).toBe(0)
    expect(readFileSync(file, 'utf8')).toBe(first)
  })

  test('--remove undoes it', () => {
    expect(runInstallGuards(install, ['--remove'], io().io)).toBe(0)
    expect(existsSync(file)).toBe(false)
    expect(existsSync(join(home, 'guards'))).toBe(false)
    expect(runInstallGuards(install, ['--remove'], io().io)).toBe(0)
  })
})

const hookCommand = () =>
  JSON.parse(readFileSync(join(home, 'guards', 'settings.json'), 'utf8')).hooks.PreToolUse[0].hooks[0].command as string
const sha = () => /--sha ([0-9a-f]{64})/.exec(hookCommand())?.[1] as string
/** The rules file the installed hook names: its own file, by hash (install.ts rulesFileFor). */
const rulesPath = () => JSON.parse(/--config ("(?:[^"\\]|\\.)*")/.exec(hookCommand())?.[1] as string) as string

async function runGuardHookProcess(rules: string, extra: string[], stdin: string) {
  const argv = [
    process.execPath,
    join(import.meta.dir, '..', 'src', 'cli.ts'),
    'guard-hook',
    '--config',
    rules,
    ...extra,
  ]
  const p = Bun.spawn(argv, {
    stdin: new Response(stdin),
    stdout: 'pipe',
    stderr: 'pipe',
    env: bridgeChildEnv(argv, { TALOS_TEST_ROOT: root, HOME: userHome }).env,
  })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  if (code !== 0) throw new Error(`guard-hook exited with ${code}: ${err.trim()}`)
  return { out, code }
}

describe('guard-hook process', () => {
  beforeEach(() => {
    expect(runInstallGuards(install, [], { out: () => {}, err: () => {} })).toBe(0)
  })
  const run = (stdin: string) => runGuardHookProcess(rulesPath(), ['--sha', sha()], stdin)
  const ask = async (extra: string[]) => {
    const { out } = await runGuardHookProcess(
      rulesPath(),
      extra,
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }),
    )
    return out.trim() ? JSON.parse(out).hookSpecificOutput.permissionDecision : 'allow'
  }

  test(
    'answers a PreToolUse call with a deny, and fails closed on garbage',
    async () => {
      const denied = await run(
        JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'claude plugin install x' } }),
      )
      expect(JSON.parse(denied.out).hookSpecificOutput.permissionDecision).toBe('deny')
      const ok = await run(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }))
      expect(ok.code).toBe(0)
      expect(ok.out.trim()).toBe('')
      const bad = await run('not json')
      expect(JSON.parse(bad.out).hookSpecificOutput.permissionDecision).toBe('deny')
    },
    t(10_000),
  )

  test(
    'uses the hook working directory when deciding where an archive would unpack',
    async () => {
      const unpack = (cwd: unknown) =>
        run(
          JSON.stringify({
            session_id: 's',
            cwd,
            hook_event_name: 'PreToolUse',
            tool_name: 'Bash',
            tool_input: { command: 'tar xf a.tar' },
          }),
        )
      expect(JSON.parse((await unpack(join(home, 'workers'))).out).hookSpecificOutput.permissionDecision).toBe('deny')
      expect((await unpack(join(userHome, 'proj'))).out.trim()).toBe('')
      expect((await unpack(42)).out.trim()).toBe('') // a cwd that is not a string is ignored, not trusted
    },
    t(10_000),
  )

  test(
    'denies ordinary commands when the installed rules are emptied or edited',
    async () => {
      const rules = rulesPath()
      const original = readFileSync(rules, 'utf8')
      expect(await ask(['--sha', sha()])).toBe('allow') // untouched: an ordinary command passes
      try {
        writeFileSync(rules, '{}')
        expect(await ask(['--sha', sha()])).toBe('deny')
        writeFileSync(rules, JSON.stringify({ ...JSON.parse(original), writeDenied: [], protectedPaths: [] }))
        expect(await ask(['--sha', sha()])).toBe('deny')
      } finally {
        writeFileSync(rules, original)
      }
    },
    t(10_000),
  )

  test(
    'requires the installed hash before allowing an ordinary command',
    async () => {
      expect(await ask([])).toBe('deny') // no hash given
      expect(await ask(['--sha', '0'.repeat(64)])).toBe('deny')
      expect(await ask(['--sha', sha()])).toBe('allow')
    },
    t(10_000),
  )
})

describe('the guards reach every start', () => {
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
  test("the owner's own --settings stays in place, the deny beside it; the guards are off and that is said", () => {
    const r = withGuardsSettings(['--settings', '/x.json'], home)
    expect(r.flags).toEqual(['--disallowedTools', 'mcp__computer-use', '--settings', '/x.json'])
    expect(r.warning).toContain('NOT active')
    expect(r.warning).not.toContain("Claude Code's own computer use is NOT turned off")
    expect(withGuardsSettings(['--settings=/x.json'], home).warning).toContain('NOT active')
  })
  test('--remove tells the owner to restart now', () => {
    const out: string[] = []
    runInstallGuards(install, ['--remove'], { out: (l) => out.push(l), err: () => {} })
    expect(out.join(' ')).toContain('Restart the agent now')
    expect(out.join(' ')).toContain('every tool call')
  })
})

describe("the Mac app's own folder (app.talos.desktop): a session reads it, never writes it", () => {
  // The app keeps its git checkout and its update files here. A session that could write
  // .git/config, a hook or a ref there would get its code run by the updater (docs/SECURITY.md, updater trust).
  const appDir = join(userHome, 'Library', 'Application Support', 'app.talos.desktop')
  mkdirSync(join(appDir, 'checkout', '.git'), { recursive: true })
  const viaLink = join(root, 'link-to-app')
  symlinkSync(appDir, viaLink)
  const spaced = (p: string) => p.replace(/ /g, ' ')

  test('the file tools: Write, Edit, MultiEdit and NotebookEdit, however the path is spelled', () => {
    const files = [
      join(appDir, 'checkout', '.git', 'config'),
      join(appDir, 'checkout', '.git', 'hooks', 'post-checkout'),
      join(appDir, 'checkout', 'package.json'),
      join(appDir, 'new-file'),
      join(appDir, 'checkout', 'x', '..', '.git', 'HEAD'),
      join(viaLink, 'checkout', '.git', 'config'),
      '~/Library/Application Support/app.talos.desktop/checkout/.git/config',
      join(userHome, 'LIBRARY', 'application support', 'App.Talos.Desktop', 'checkout', '.git', 'config'),
    ]
    for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
      for (const f of files) {
        const input = tool === 'NotebookEdit' ? { notebook_path: f } : { file_path: f }
        expect(guardDecision({ tool_name: tool, tool_input: input }, cfg), `${tool} ${f}`).toBeDefined()
      }
  })

  test('reading stays allowed: the file tools that read, and shell commands that only read', () => {
    for (const tool of ['Read', 'Grep', 'Glob'])
      expect(
        guardDecision({ tool_name: tool, tool_input: { file_path: join(appDir, 'checkout', '.git', 'config') } }, cfg),
        tool,
      ).toBeUndefined()
    for (const c of [
      `cat "${appDir}/checkout/package.json"`,
      `ls -la "${appDir}"`,
      `grep -r fsmonitor "${appDir}/checkout/.git/config"`,
      `git -C "${appDir}/checkout" log -1`,
      `git -C "${appDir}/checkout" status`,
      `git -C "${appDir}/checkout" rev-parse HEAD`,
      `git -C "${appDir}/checkout" diff HEAD`,
      `git -C "${appDir}/checkout" branch --list`,
      `cp "${appDir}/checkout/package.json" /tmp/copy.json`,
      `cat ~/Library/Application Support/app.talos.desktop/checkout/package.json`,
      `echo hello > /tmp/not-there.txt`,
      `cp /tmp/a "${userHome}/Library/Application Support/Other/b"`,
    ])
      expect(bash(c), c).toBeUndefined()
  })

  test('shell commands that write there are refused: redirects, cp, mv, rm, tee, sed -i, an interpreter, git', () => {
    for (const c of [
      `echo x > "${appDir}/checkout/package.json"`,
      `echo x >> ${spaced(appDir)}/checkout/.git/config`,
      `echo x > ~/Library/Application Support/app.talos.desktop/checkout/.git/hooks/post-checkout`,
      `echo x > "$HOME/Library/Application Support/app.talos.desktop/f"`,
      `cp /tmp/x "${appDir}/checkout/.git/config"`,
      `mv /tmp/x "${appDir}/checkout/.git/config"`,
      `rm -rf "${appDir}/checkout"`,
      `rm "${appDir}/checkout/package.json"`,
      `echo x | tee "${appDir}/checkout/.git/config"`,
      `sed -i '' s/a/b/ "${appDir}/checkout/.git/config"`,
      `python3 -c "open('${appDir}/checkout/.git/config','w')"`,
      `git -C "${appDir}/checkout" config core.fsmonitor /tmp/evil`,
      `git -C "${appDir}/checkout" checkout --detach abc123`,
      `git -C "${appDir}/checkout" reset --hard abc123`,
      `git -C "${appDir}/checkout" update-ref refs/heads/main abc123`,
      `git -C "${appDir}/checkout" commit -m x`,
      `git -C "${appDir}/checkout" branch -f main abc123`,
      `cd "${appDir}/checkout" && git checkout --detach abc123`,
      `cd "${appDir}" && rm -rf checkout`,
      `echo x > ${viaLink}/checkout/.git/config`,
      `echo x > "${userHome}/LIBRARY/application support/APP.TALOS.DESKTOP/checkout/.git/config"`,
      `git -C "${userHome}/library/application support/app.talos.desktop/checkout" config core.hooksPath /tmp/h`,
    ])
      expect(bash(c), c).toBeDefined()
  })

  test('the permission rule: one Edit( ) rule for the folder (and its contents), no lower-case copies', () => {
    const real = realpathSync(userHome)
    const folder = join(real, 'Library', 'Application Support', 'app.talos.desktop')
    const rules = denyRules(cfg).filter((r) => r.toLowerCase().includes('app.talos.desktop'))
    expect(rules.sort()).toEqual([`Edit(/${folder}/**)`, `Edit(/${folder})`].sort())
  })
})

describe("the updater's working folder, <Talos home>/auto-update (the copied apply script bash runs, pending.json, check-now.json)", () => {
  const dir = join(home, 'auto-update')
  mkdirSync(dir, { recursive: true })
  test('the file tools never write it, however the path is spelled', () => {
    for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
      for (const f of [
        join(dir, 'auto-update-apply.sh'),
        join(dir, 'pending.json'),
        join(dir, 'check-now.json'),
        join(dir, 'x', '..', 'pending.json'),
        join(home, 'AUTO-UPDATE', 'Pending.json'),
      ]) {
        const input = tool === 'NotebookEdit' ? { notebook_path: f } : { file_path: f }
        expect(guardDecision({ tool_name: tool, tool_input: input }, cfg), `${tool} ${f}`).toBeDefined()
      }
  })
  test('shell writes are refused, reads are not', () => {
    for (const c of [
      `echo x > "${dir}/pending.json"`,
      `cp /tmp/evil.sh "${dir}/auto-update-apply.sh"`,
      `mv /tmp/evil.sh ${dir}/auto-update-apply.sh`,
      `sed -i "" s/a/b/ ${dir}/auto-update-apply.sh`,
      `rm ${dir}/pending.json`,
      'echo x > $TALOS_APP_HOME/auto-update/check-now.json',
    ])
      expect(bash(c), c).toBeDefined()
    for (const c of [`cat "${dir}/pending.json"`, `ls -la ${dir}`, `cp ${dir}/pending.json /tmp/p.json`])
      expect(bash(c), c).toBeUndefined()
  })
  test('one Edit( ) rule for it (and its contents), no lower-case copies', () => {
    const rules = denyRules(cfg).filter((r) => r.toLowerCase().includes('/auto-update'))
    const real = realpathSync(dir)
    expect(rules.sort()).toEqual([`Edit(/${real}/**)`, `Edit(/${real})`].sort())
  })
})

describe("more ways to write the app's folders: links, downloads, unpacking, cp -t, find, the data-volume spelling", () => {
  const appDir = join(userHome, 'Library', 'Application Support', 'app.talos.desktop')
  const dir = join(home, 'auto-update')
  test('refused (a tripwire, not a fence)', () => {
    for (const c of [
      `ln "${appDir}/checkout/.git/config" /tmp/hard-link`,
      `ln /tmp/x "${appDir}/checkout/.git/hooks/post-checkout"`,
      `ln -s "${appDir}/checkout" /tmp/soft`,
      `ln ${dir}/pending.json /tmp/p`,
      `curl -o "${appDir}/checkout/.git/config" https://example.com/x`,
      `curl --output ${dir}/auto-update-apply.sh https://example.com/x`,
      `cd "${appDir}/checkout" && curl -O https://example.com/x`,
      `wget -O "${appDir}/checkout/.git/config" https://example.com/x`,
      `cd ${dir} && wget https://example.com/x`,
      `tar -C "${appDir}" -xf /tmp/x.tar`,
      `tar -xf /tmp/x.tar -C ${dir}`,
      `cp -t "${appDir}/checkout" /tmp/a /tmp/b`,
      `find "${appDir}/checkout" -name x -delete`,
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
