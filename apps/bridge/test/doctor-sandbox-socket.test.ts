// R0754: with the OS sandbox on, `talos-app doctor` warns when the settings Talos launches with let a session reach Talos's own
// socket (allowAllUnixSockets, or an allowUnixSockets entry that covers run/hub.sock). It only says so: nothing is stripped.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { osSandboxSocketCheck } from '../src/doctor-sandbox.ts'
import { guardsFile } from '../src/guards/main-launch.ts'
import { tempHome } from './helpers.ts'

const WARN =
  "Your sandbox settings let sessions reach Talos's own socket (allowAllUnixSockets or allowUnixSockets). Sessions can then ask Talos for what Main can."

function home(opts: { on?: boolean; network?: unknown }) {
  const h = join(tempHome(), 'app')
  mkdirSync(join(h, 'guards'), { recursive: true, mode: 0o700 })
  writeFileSync(join(h, 'config.json'), JSON.stringify({ os_sandbox: opts.on ?? true }))
  writeFileSync(guardsFile(h), JSON.stringify({ sandbox: opts.network === undefined ? {} : { network: opts.network } }))
  return h
}

describe('doctor: OS sandbox Unix sockets', () => {
  test('allowAllUnixSockets: true warns, in these words', () => {
    const c = osSandboxSocketCheck(home({ network: { allowAllUnixSockets: true } }))
    expect(c).toEqual({ level: 'warn', name: 'OS sandbox Unix sockets', detail: WARN })
  })

  test('an allowUnixSockets entry that is the socket, or a folder above it, warns', () => {
    for (const rel of ['run/hub.sock', 'run', '']) {
      const h = home({})
      const entry = rel ? join(h, rel) : h
      writeFileSync(guardsFile(h), JSON.stringify({ sandbox: { network: { allowUnixSockets: [entry] } } }))
      expect(osSandboxSocketCheck(h)?.level, rel).toBe('warn')
    }
  })

  test('an unrelated socket, no network keys, a false flag, or the sandbox off: no row', () => {
    const h = home({ network: { allowUnixSockets: ['/var/run/docker.sock'], allowAllUnixSockets: false } })
    expect(osSandboxSocketCheck(h)).toBeUndefined()
    expect(osSandboxSocketCheck(home({}))).toBeUndefined()
    expect(osSandboxSocketCheck(home({ on: false, network: { allowAllUnixSockets: true } }))).toBeUndefined()
  })
})
