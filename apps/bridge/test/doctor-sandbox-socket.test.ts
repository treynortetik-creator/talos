// R0754: with the OS sandbox on, `talos-app doctor` warns when the settings Talos launches with let a session reach Talos's own
// socket (allowAllUnixSockets, or an allowUnixSockets entry that covers run/hub.sock). It only says so: nothing is stripped.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { osSandboxSocketCheck } from '../src/doctor-sandbox.ts'
import { guardsFile } from '../src/guards/main-launch.ts'
import { tempHome } from './helpers.ts'

function home(opts: { on?: boolean; network?: unknown }) {
  const h = join(tempHome(), 'app')
  mkdirSync(join(h, 'guards'), { recursive: true, mode: 0o700 })
  writeFileSync(join(h, 'config.json'), JSON.stringify({ os_sandbox: opts.on ?? true }))
  writeFileSync(guardsFile(h), JSON.stringify({ sandbox: opts.network === undefined ? {} : { network: opts.network } }))
  return h
}

describe('doctor: OS sandbox Unix sockets', () => {
  test('every socket allowed, or an entry that is the hub socket or a folder above it, warns', () => {
    expect(osSandboxSocketCheck(home({ network: { allowAllUnixSockets: true } }))?.level).toBe('warn')
    for (const rel of ['run/hub.sock', 'run', '']) {
      const h = home({})
      const entry = rel ? join(h, rel) : h
      writeFileSync(guardsFile(h), JSON.stringify({ sandbox: { network: { allowUnixSockets: [entry] } } }))
      expect(osSandboxSocketCheck(h)?.level, rel).toBe('warn')
    }
  })
})
