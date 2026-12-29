import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadExampleConfig } from '@talos-app/testkit'
import { ConfigFile } from '../src/config-file.ts'
import { desktopHandoffPath } from '../src/desktop-handoff.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function rig(macApp: boolean) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'dhand-')))
  dirs.push(home)
  const talosHome = join(home, '.talos-app')
  mkdirSync(talosHome)
  const path = join(talosHome, 'config.json')
  writeFileSync(path, JSON.stringify(loadExampleConfig('default')))
  const config = new ConfigFile(path, { roots: { home, talosHome }, macApp: () => macApp })
  const handed = () => JSON.parse(readFileSync(desktopHandoffPath(talosHome), 'utf8'))
  const onDisk = () => JSON.parse(readFileSync(path, 'utf8'))
  return { config, talosHome, handed, onDisk }
}

describe('desktop.json settings from the phone and the agent', () => {
  test('the hand-off file is readable by its owner only, and a second patch replaces the same key cleanly', () => {
    const x = rig(true)
    x.config.applyPatch(x.config.config.rev, { keep_awake_on_ac: true }, 1)
    expect(statSync(desktopHandoffPath(x.talosHome)).mode & 0o777).toBe(0o600)
    x.config.applyPatch(x.config.config.rev, { keep_awake_on_ac: false, auto_update: true }, 2)
    expect(statSync(desktopHandoffPath(x.talosHome)).mode & 0o777).toBe(0o600)
    expect(x.handed()).toMatchObject({ v: 1, set: { keep_awake_on_ac: false, auto_update: true } })
    // no temp file is left behind
    expect(readdirSync(x.talosHome).filter((n) => n.includes('.tmp'))).toEqual([])
  })

  test('a patch with an ordinary setting too saves that setting and hands over the switch', () => {
    const x = rig(true)
    const r = x.config.applyPatch(x.config.config.rev, { timezone: 'Europe/Paris', sdk_default: true })
    expect(r).toMatchObject({ ok: true })
    expect(x.onDisk().timezone).toBe('Europe/Paris')
    expect(x.onDisk().sdk_default).toBeUndefined()
    expect(x.handed().set).toEqual({ sdk_default: true })
  })

  test('a stale base revision is refused and nothing is handed over', () => {
    const x = rig(true)
    expect(x.config.applyPatch(x.config.config.rev + 5, { auto_update: true })).toMatchObject({
      ok: false,
      code: 'config_conflict',
    })
    expect(() => statSync(desktopHandoffPath(x.talosHome))).toThrow()
  })
})
