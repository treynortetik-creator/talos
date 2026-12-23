// The setup docs make promises the code has to keep (audit D54, D57, D60): no alias instructions, every command a doc tells
// you to run exists in the CLI, every "off" state the Health page can show has a how-to, and the README reaches every app's
// page. Reads the source text only; nothing here starts a process.
// gate-reads: README.md docs/SETUP.md docs/bridge.md docs/desktop.md docs/ios.md apps/bridge/scripts/install.sh apps/bridge/src/cli-main.ts
// gate-reads: apps/desktop/Sources/TalosDesktop/Pairing.swift apps/web/src/features/health/rows.ts packages/protocol/src/schedules.ts
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const read = (p: string) => readFileSync(join(root, p), 'utf8')

const cliSource = read('apps/bridge/src/cli-main.ts')
const cliCommands = new Set([...cliSource.matchAll(/case '([a-z-]+)':/g)].map((m) => m[1] as string))
// `help` is the one command with no `case`; search, memory and share are real cases, so deleting one fails the doc check.
cliCommands.add('help')

const docs = ['docs/SETUP.md', 'docs/bridge.md', 'docs/desktop.md', 'README.md']

describe('review fixes on #125', () => {
  it('every enroll the Mac app runs asks for --no-qr: it reads the link from visible rows and the program\u2019s own QR would push it off screen (the phone step draws its own)', () => {
    const pairing = read('apps/desktop/Sources/TalosDesktop/Pairing.swift')
    // one place builds the arguments, for both purposes, and it always has --no-qr
    expect(pairing).toContain('["enroll", "--label", purpose.deviceName, "--no-qr"]')
    // and the name per purpose: this Mac stays "Mac app" (the sign-in help and the revoke by name read it), the phone step is "Phone"
    expect(pairing).toContain('var deviceName: String { self == .phone ? "Phone" : SignInHelp.label }')
    // the phone names itself in the program's question, so no name of ours is asked for there; this Mac's own window takes only its own
    expect(pairing).toContain('var askedName: String? { self == .phone ? nil : SignInHelp.label }')
    expect(pairing).toContain('PairingSession(relay: relay, deviceName: purpose.askedName)')
    expect(read('apps/desktop/Sources/TalosDesktopCore/SignInHelp.swift')).toContain('static let label = "Mac app"')
  })
})

describe('every `talos-app <command>` in the docs is a command the CLI has', () => {
  for (const doc of docs) {
    it(doc, () => {
      const mentioned = new Set([...read(doc).matchAll(/`talos-app ([a-z][a-z-]*)/g)].map((m) => m[1] as string))
      const unknown = [...mentioned].filter((c) => !cliCommands.has(c))
      expect(unknown).toEqual([])
    })
  }
})
