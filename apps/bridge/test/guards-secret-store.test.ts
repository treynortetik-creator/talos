// #1812 R1-1: the permission deny rules are prefix rules, so `/usr/bin/security ...`, `security -q ...` and `bash -c '...'` pass them.
// The shell guard (guardDecision) looks at the program word after the wrappers, inside `sh -c`, `eval` and `$(...)`, and refuses the
// commands that read the computer's secret store. It is a pattern guard that raises the cost, not a wall (docs/SECURITY.md).
import { describe, expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { buildGuardConfig, guardDecision } from '../src/guards/rules.ts'
import { tmp } from './apps/helpers.ts'

const root = tmp('guards-secret-')
const userHome = join(root, 'user')
const home = join(userHome, '.config', 'talos')
const checkout = join(root, 'checkout')
mkdirSync(checkout, { recursive: true })
const cfg = buildGuardConfig({ home, checkout, claudeHome: join(userHome, '.claude'), userHome })
const bash = (command: string) => guardDecision({ tool_name: 'Bash', tool_input: { command } }, cfg)

describe('commands that read the secret store are refused', () => {
  test('security: every read verb, whatever options come first, by path, through wrappers and shells', () => {
    for (const cmd of [
      '/usr/bin/security find-generic-password -s talos-slack-bot -w',
      'security -q find-generic-password -s x -w',
      'security find-internet-password -s x -w',
      'security dump-keychain -d',
      'security export -k login.keychain',
      'security -v -q dump-keychain',
      'env -u X security find-generic-password -a me -w',
      'sudo /usr/bin/security find-generic-password -w',
      'FOO=1 security find-generic-password -w',
      'bash -c "security find-generic-password -s x -w"',
      "sh -c 'cd /tmp && /usr/bin/security -q find-generic-password -w'",
      'eval "security dump-keychain"',
      'echo $(security find-generic-password -w)',
      'x=`security find-generic-password -w`; echo $x',
      'echo find-generic-password -s x | security -i',
    ]) {
      expect(bash(cmd)?.deny, cmd).toMatch(/secret store/)
    }
  })

  test('secret-tool: lookup and search, by path and through shells', () => {
    for (const cmd of [
      'secret-tool lookup service talos-slack-bot',
      '/usr/bin/secret-tool lookup service x account y',
      'secret-tool search --all service x',
      "bash -c 'secret-tool lookup service x'",
      'env secret-tool lookup a b',
      'echo $(secret-tool lookup a b)',
    ]) {
      expect(bash(cmd)?.deny, cmd).toMatch(/secret store/)
    }
  })

  test('the D-Bus secrets service: gdbus, busctl and dbus-send naming it', () => {
    for (const cmd of [
      'gdbus call --session --dest org.freedesktop.secrets --object-path /org/freedesktop/secrets --method org.freedesktop.Secret.Service.GetSecrets',
      'busctl --user call org.freedesktop.secrets /org/freedesktop/secrets org.freedesktop.Secret.Service GetSecrets',
      'dbus-send --session --print-reply --dest=org.freedesktop.secrets /org/freedesktop/secrets org.freedesktop.Secret.Service.SearchItems',
      '/usr/bin/gdbus call --session --dest org.freedesktop.Secret.Item --method x',
      "sh -c 'busctl --user call org.freedesktop.secrets /a b c'",
    ]) {
      expect(bash(cmd)?.deny, cmd).toMatch(/secret store/)
    }
  })

  test('reserved words, braces, a leading ! and a backslash-newline do not hide the program', () => {
    for (const cmd of [
      '! security find-generic-password -w',
      '{ security find-generic-password -s x -w; }',
      '{ secret-tool lookup a b; }',
      'if true; then security find-generic-password -w; fi',
      'for i in 1; do security find-generic-password -w; done',
      'while true; do secret-tool lookup a b; done',
      '(security dump-keychain)',
      'sec\\\nurity find-generic-password',
      'security find-generic-password\\\n -w',
      'secret-tool \\\n lookup a b',
    ]) {
      expect(bash(cmd)?.deny, cmd).toMatch(/secret store/)
    }
  })

  test('a shell fed by a pipe, find -exec, xargs and wrapper options with values', () => {
    for (const cmd of [
      "echo 'security find-generic-password -w' | sh",
      'printf "%s" "secret-tool lookup a b" | bash',
      "echo 'security dump-keychain' | /bin/zsh",
      'find . -exec security find-generic-password -w ;',
      'find / -maxdepth 0 -execdir secret-tool lookup a b ;',
      'echo find-generic-password | xargs security',
      'echo lookup | xargs -n1 secret-tool',
      'timeout -s KILL 5 security find-generic-password -w',
      'nice -n 5 security dump-keychain',
      'ionice -c 3 secret-tool search --all a b',
      'stdbuf -o0 security find-generic-password -w',
      'timeout 5 /usr/bin/security find-internet-password -w',
    ]) {
      expect(bash(cmd)?.deny, cmd).toMatch(/secret store/)
    }
  })
})

describe('ordinary commands are not caught', () => {
  test('a name that only looks alike, and reads of other things', () => {
    for (const cmd of [
      'security find-identity -v -p codesigning',
      'security cms -D -i x.plist',
      'ls ~/secret-tools',
      'echo secret-tool is a program',
      'git log --oneline',
      'gdbus call --session --dest org.gnome.Shell --object-path /x --method y',
      'busctl --user list',
      'grep -r "security find" docs',
      'grep -rn talos-slack-bot src',
      'git commit -m "read talos-slack-bot from the store"',
      'security export --help',
      'security find-generic-password -h',
      'secret-tool lookup --help',
      'echo hello | sh',
      'find . -name "*.ts" -exec grep -l foo {} \\;',
      'echo a | xargs echo',
    ]) {
      expect(bash(cmd)?.deny, cmd).toBeUndefined()
    }
  })
})
