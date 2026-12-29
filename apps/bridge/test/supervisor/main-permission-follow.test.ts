import { afterEach, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  followMainMode,
  rememberMainMode,
  restoredMainMode,
  restoredPaneArgs,
} from '../../src/supervisor/main-permission-state.ts'

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})
const home = () => {
  const h = mkdtempSync(join(tmpdir(), 'talos-modefollow-'))
  roots.push(h)
  return h
}
const A = '11111111-2222-3333-4444-555555555555'
const B = '00000000-2222-3333-4444-555555555555'
const stateFile = (h: string) => join(h, 'sdk-host-requests', '.main-permission-state')

it('a damaged saved mode does not stop the start: Main asks, and the owner is told once', () => {
  for (const bad of ['{"session":', 'null', `{"session":"${A}","mode":"yolo"}`]) {
    const h = home()
    rememberMainMode(h, A, 'auto')
    writeFileSync(stateFile(h), bad, { mode: 0o600 })
    const said: Array<{ kind: string; text?: string }> = []
    const start = () =>
      restoredMainMode(
        h,
        A,
        () => 'bypassPermissions',
        (e) => said.push(e as { kind: string }),
      )
    expect([start(), start()]).toEqual(['default', 'default'])
    expect(said).toHaveLength(1)
  }
})

it('a narrower mode follows a new session and overrides bypass on restart', () => {
  const h = home()
  rememberMainMode(h, A, 'default')
  followMainMode(h, A, B, { audit: () => {} })
  const args = restoredPaneArgs(h, B, ['--permission-mode=bypassPermissions'], h, { HOME: h }, undefined)
  expect(args).toEqual(['--permission-mode=default'])
})
