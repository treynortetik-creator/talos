// The four desktop.json switches (sdk_default, auto_update, unstick_main, keep_awake_on_ac) through the real ConfigFile: a phone
// patch and an agent patch are handed to the Mac app in one small file, never stored in config.json, and refused where there is
// no Mac app. Entry points: ConfigFile.applyPatch (phone: config.patch; agent: { agent: true }) and the agent's settings proposal.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DESKTOP_JSON_KEYS, resolveConfigChanges } from '@talos-app/protocol'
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
  for (const key of DESKTOP_JSON_KEYS)
    for (const agent of [false, true])
      for (const value of [true, false])
        test(`${key}=${value} from ${agent ? 'the agent' : 'a phone'} is handed over with the exact value`, () => {
          const x = rig(true)
          const rev = x.config.config.rev
          expect(x.config.applyPatch(rev, { [key]: value }, 1_700_000_000_000, { agent })).toMatchObject({ ok: true })
          expect(x.handed().set).toEqual({ [key]: value })
          // not stored: config.json is untouched and the rev did not move
          expect(x.onDisk()[key]).toBeUndefined()
          expect(x.config.config.rev).toBe(rev)
        })

  test('the agent proposal path accepts each key as a settings change', () => {
    const x = rig(true)
    for (const key of DESKTOP_JSON_KEYS)
      expect(resolveConfigChanges([{ path: key, value: true }], x.config.config)).toMatchObject({ ok: true })
  })

  test('values that are not true or false are refused and nothing is handed over', () => {
    const x = rig(true)
    for (const bad of ['yes', 1, null, {}, []]) {
      for (const key of DESKTOP_JSON_KEYS) {
        const r = x.config.applyPatch(x.config.config.rev, { [key]: bad })
        expect(r, `${key}=${JSON.stringify(bad)}`).toMatchObject({ ok: false })
      }
      expect(resolveConfigChanges([{ path: 'auto_update', value: bad }], x.config.config).ok).toBe(false)
    }
    expect(() => statSync(desktopHandoffPath(x.talosHome))).toThrow()
  })

  test('an unknown key next to a good one refuses the whole patch', () => {
    const x = rig(true)
    const r = x.config.applyPatch(x.config.config.rev, { auto_update: true, desktop_secret: true })
    expect(r).toMatchObject({ ok: false, code: 'config_field_forbidden' })
    expect(() => statSync(desktopHandoffPath(x.talosHome))).toThrow()
    expect(resolveConfigChanges([{ path: 'desktop_secret', value: true }], x.config.config).ok).toBe(false)
  })

  test('the hand-off file is readable by its owner only, and a second patch replaces the same key cleanly', () => {
    const x = rig(true)
    x.config.applyPatch(x.config.config.rev, { keep_awake_on_ac: true }, 1)
    expect(statSync(desktopHandoffPath(x.talosHome)).mode & 0o777).toBe(0o600)
    x.config.applyPatch(x.config.config.rev, { keep_awake_on_ac: false, auto_update: true }, 2)
    expect(statSync(desktopHandoffPath(x.talosHome)).mode & 0o777).toBe(0o600)
    expect(x.handed()).toMatchObject({ v: 1, set: { keep_awake_on_ac: false, auto_update: true } })
    // no temp file is left behind
    expect(Bun.spawnSync(['ls', '-A', x.talosHome]).stdout.toString()).not.toContain('.tmp')
  })

  test('a torn hand-off file left by a crash is replaced, not trusted', () => {
    const x = rig(true)
    writeFileSync(desktopHandoffPath(x.talosHome), '{"v":1,"set":{"auto_up')
    expect(x.config.applyPatch(x.config.config.rev, { unstick_main: false })).toMatchObject({ ok: true })
    expect(x.handed().set).toEqual({ unstick_main: false })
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

  test('with no Mac app the patch is refused in plain words, from the phone and from the agent, and nothing is written', () => {
    const x = rig(false)
    for (const agent of [false, true])
      for (const key of DESKTOP_JSON_KEYS) {
        const r = x.config.applyPatch(x.config.config.rev, { [key]: true }, 0, { agent })
        expect(r).toMatchObject({ ok: false, code: 'config_field_forbidden' })
        expect(r.ok ? '' : r.message).toMatch(/belongs to the Mac app/)
      }
    expect(() => statSync(desktopHandoffPath(x.talosHome))).toThrow()
    expect(x.onDisk().sdk_default).toBeUndefined()
  })
})
