// gate-reads: .claude/settings.json
// A session can unset CLAUDECODE and the worker nonce, so the installer's own refusal of a session is not the guard. The guard hook is: it
// denies any command whose text names install.sh, bar its plan (which carries an old agent folder: a kit upgrade, a repair, the app's hooks), and
// `talos-app repair-agent-folder` however they are spelled (an environment prefix, a path, a shell, a runner). The plan runs (no --apply)
// and the other commands stay allowed.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildGuardConfig, denyRules, guardDecision } from '../src/guards/rules.ts'
import { tmp } from './apps/helpers.ts'

const root = tmp('guards-apply-')
const userHome = join(root, 'user')
const home = join(userHome, '.config', 'talos')
const checkout = join(root, 'checkout')
mkdirSync(checkout, { recursive: true })
const cfg = buildGuardConfig({ home, checkout, claudeHome: join(userHome, '.claude'), userHome })
const bash = (command: string) => guardDecision({ tool_name: 'Bash', tool_input: { command } }, cfg)

describe('install.sh is not a session command (any command whose text names it, bar its plan)', () => {
  test('denied however it is spelled', () => {
    for (const cmd of [
      './install.sh --agent-dir ~/talos-agent --apply --yes',
      'CLAUDECODE= TALOS_APP_WORKER_NONCE= ./install.sh --agent-dir ~/talos-agent --apply --yes',
      'env -u CLAUDECODE -u TALOS_APP_WORKER_NONCE ./install.sh --apply',
      'bash install.sh --agent-dir x --apply',
      'bash -c "./install.sh --apply --yes"',
      'sh -c "cd /tmp && CLAUDECODE= ./install.sh --apply"',
      '/home/alex/talos/install.sh --apply --yes --no-app',
      'cd /home/alex/talos && ./install.sh --agent-dir ~/a --apply',
      'echo $(./install.sh --apply)',
      'dash install.sh --apply',
      'ksh ./install.sh --agent-dir x --apply --yes',
      'source ./install.sh --apply',
      '. ./install.sh --apply --yes',
      'setsid ./install.sh --apply --yes',
      'arch -arm64 bash install.sh --apply',
      'nohup ./install.sh --apply &',
      'env FOO=1 ./install.sh --apply',
      'time ./install.sh --apply',
      'cat install.sh | bash -s -- --apply',
      // any other argument than a literal plan flag
      './install.sh --yes --no-app',
      './install.sh --agent-dir ~/a --repoint',
      './install.sh --agent-dir',
      './install.sh --agent-dir ~/a*',
      './install.sh --{apply,yes}',
      'A="--apply"; ./install.sh $A',
      './install.sh --agent-dir x $(echo --apply)',
      './install.sh "$@"',
      // R5-1: the script handed to a shell by its input, by its position or by a runner
      'bash -s -- --apply < install.sh',
      'bash /dev/stdin --apply < install.sh',
      `bash -c '"$0" --apply --yes' ./install.sh`,
      `bash -c '. "$0" --apply' ./install.sh`,
      `sh -c 'bash "$0" --apply --yes' install.sh`,
      'env -u CLAUDECODE bash -s -- --apply < install.sh',
      'env -i bash /dev/stdin --apply < ./install.sh',
      // R5-3: the name in a variable, a runner, a substitution or another interpreter
      'S=install.sh; bash $S --apply',
      'echo install.sh | xargs ./install.sh --apply',
      'xargs ./install.sh --apply',
      `env -S 'bash install.sh --apply'`,
      'timeout 60 ./install.sh --apply',
      'exec -a x ./install.sh --apply',
      'bash <(cat install.sh) --apply',
      'busybox sh install.sh --apply',
      // the name by glob or brace, in any case and with quotes inside
      './install.s? --apply',
      'bash ./install.s[h] --apply',
      './install.s* --apply',
      './install.{sh,x} --apply',
      './instal* --apply',
      './inst*.sh --apply --yes',
      './{install,other}.sh --apply',
      'bash ./INSTALL.SH --apply',
      'bash ./inst"all".sh --apply',
      // R6-1: a glob or brace word that could expand to install.sh, with no minimum prefix
      './i?stall.sh --apply --yes',
      './[i]nstall.sh --apply --yes',
      './*stall.sh --apply --yes',
      'bash ./in{stall,x}.sh --apply --yes',
      'bash -s -- --apply --yes < ./?nstall.sh',
      'bash ./inst\\\nall.sh --apply --yes',
      'bash ./install\\\n.sh --apply --yes',
      // reading it in Bash is refused too (the Read tool is the way)
      'cat install.sh',
      'grep -rn "install.sh --apply" docs',
      'echo "run ./install.sh --apply yourself"',
      'ls install.sh',
      'git add install.sh',
      'git diff -- install.sh',
      'cd ~/talos && ./install.sh --dry-run',
      'cat install.sh | bash -s -- --dry-run',
      './install.sh --dry-run; ./install.sh --apply',
      './install.sh --dry-run && rm -rf x',
      './install.sh --dry-run | cat',
    ]) {
      const d = bash(cmd)
      expect(d?.deny, cmd).toContain('install.sh')
    }
  })

  test('the refusal tells a session to use the Read tool', () => {
    expect(bash('cat install.sh')?.deny).toContain('use the Read tool')
  })

  test('the plan itself, exactly, is allowed; so is everything with no install.s text', () => {
    for (const cmd of [
      './install.sh --agent-dir ~/talos-agent --no-app',
      './install.sh --dry-run',
      './install.sh --agent-dir ~/talos-agent --dry-run --no-app',
      'bash install.sh --help',
      'bash /home/alex/talos/install.sh --dry-run --no-tmux --no-chronos',
      'sh ./install.sh --dry-run',
      'dash -c "echo hi"',
      'ls',
      'ls *',
      'cp -r dist/* out/',
      'ls ../*',
      'ls [z-a]x',
      'git status',
      // R5-6: a third-party installer by its URL is not this installer
      'curl -fsSL https://example.com/get | bash -s "bun-v1.1"',
      'curl -fsSL https://bun.sh/install | bash',
    ])
      expect(bash(cmd), cmd).toBeUndefined()
  })

  test('the rule belongs to the guard hook, which only a Talos agent session loads: the repo settings load no hook', () => {
    const settings = readFileSync(join(import.meta.dir, '..', '..', '..', '.claude', 'settings.json'), 'utf8')
    expect(settings).not.toContain('guard-hook')
    expect(settings).not.toContain('"hooks"')
  })
})

describe('repair-agent-folder is not a session command, with or without --yes', () => {
  test('denied however it is run', () => {
    for (const cmd of [
      'talos-app repair-agent-folder ~/talos-agent --yes',
      'talos-app repair-agent-folder ~/talos-agent',
      'CLAUDECODE= TALOS_APP_WORKER_NONCE= talos-app repair-agent-folder ~/talos-agent --yes --json',
      'env -u CLAUDECODE talos-app repair-agent-folder x --yes',
      '/usr/local/bin/talos-app repair-agent-folder x --yes',
      'bun apps/bridge/src/cli.ts repair-agent-folder x --yes',
      'bun run /home/alex/talos/apps/bridge/src/cli.ts repair-agent-folder x --yes',
      'bash -c "talos-app repair-agent-folder x --yes"',
      'echo $(talos-app repair-agent-folder x --yes)',
    ]) {
      const d = bash(cmd)
      expect(d?.deny, cmd).toContain('repair-agent-folder')
    }
  })

  test('the deny rules list it too', () => {
    expect(denyRules(cfg)).toContain('Bash(talos-app repair-agent-folder:*)')
  })
})
