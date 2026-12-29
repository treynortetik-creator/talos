import { expect, test } from 'bun:test'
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

test('shell commands cannot read the system secret store', () => {
  for (const cmd of [
    '/usr/bin/security find-generic-password -w',
    'security -q find-internet-password -w',
    'security export -k login.keychain',
    'eval "security dump-keychain"',
    'echo $(security find-generic-password -w)',
    'echo find-generic-password | xargs security',
    'echo "secret-tool lookup a b" | bash',
    'secret-tool search --all service x',
    'find . -exec security find-generic-password -w ;',
    'busctl --user call org.freedesktop.secrets /a b c',
    'gdbus call --session --dest org.freedesktop.Secret.Item --method x',
    'dbus-send --session --print-reply --dest=org.freedesktop.secrets /org/freedesktop/secrets org.freedesktop.Secret.Service.SearchItems',
  ])
    expect(bash(cmd), cmd).toBeDefined()
  expect(bash('security find-identity -v -p codesigning')).toBeUndefined()
})
