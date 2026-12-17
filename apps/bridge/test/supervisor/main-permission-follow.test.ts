import { afterEach, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { followMainMode, rememberMainMode, restoredMainMode } from '../../src/supervisor/main-permission-state.ts'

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

it('moves the saved mode to the new session id', () => {
  const h = home()
  rememberMainMode(h, A, 'default')
  const said: unknown[] = []
  followMainMode(h, A, B, { tell: (e) => said.push(e), audit: () => {} })
  expect(restoredMainMode(h, B, () => 'bypassPermissions', undefined)).toBe('default')
  expect(said).toEqual([])
})

it('says nothing when there is no saved mode', () => {
  const h = home()
  const said: unknown[] = []
  followMainMode(h, A, B, { tell: (e) => said.push(e), audit: () => {} })
  expect(said).toEqual([])
})

it('a failed save is audited and the owner is told, never swallowed', () => {
  const h = home()
  rememberMainMode(h, A, 'default')
  const said: Array<{ kind: string; text?: string }> = []
  const audited: string[] = []
  followMainMode(
    h,
    A,
    B,
    { tell: (e) => said.push(e as { kind: string; text?: string }), audit: (e) => audited.push(e) },
    () => {
      throw Error('disk full')
    },
  )
  expect(audited).toEqual(['main_mode_follow_failed'])
  expect(said).toHaveLength(1)
  expect(said[0]?.kind).toBe('sdk_line')
  expect(said[0]?.text).toBe(
    'Main could not keep its permission setting for the new conversation. After a restart it will use its usual setting.',
  )
})

const readSaid =
  'Main could not keep its permission setting for the new conversation. Check its permission setting after the next restart.'
const stateFile = (h: string) => join(h, 'sdk-host-requests', '.main-permission-state')
const keep = () => {}

it('a follow whose read fails is audited and told: the next start, reading the old session, is not a silent widening', () => {
  const h = home()
  rememberMainMode(h, A, 'default') // the owner narrowed Main to Ask me under A
  const said: Array<{ kind: string; text?: string }> = []
  const audited: string[] = []
  // a read that fails while /clear moves Main to B (a transient EIO, injected: no file-mode trick that root would pass)
  followMainMode(
    h,
    A,
    B,
    { tell: (e) => said.push(e as { kind: string; text?: string }), audit: (e) => audited.push(e) },
    keep,
    () => ({ kind: 'invalid' }),
  )
  expect(audited).toEqual(['main_mode_follow_failed'])
  expect(said).toEqual([{ kind: 'sdk_line', text: readSaid }])
  // the next start under B still finds A's mode: it falls back to the usual setting, which the owner was told
  expect(restoredMainMode(h, B, () => 'bypassPermissions', undefined)).toBeUndefined()
})

it('a saved mode that does not parse is audited and told on a follow', () => {
  const h = home()
  rememberMainMode(h, A, 'default')
  writeFileSync(stateFile(h), '{"session":', { mode: 0o600 })
  const said: Array<{ kind: string; text?: string }> = []
  const audited: string[] = []
  followMainMode(h, A, B, {
    tell: (e) => said.push(e as { kind: string; text?: string }),
    audit: (e) => audited.push(e),
  })
  expect(audited).toEqual(['main_mode_follow_failed'])
  expect(said).toEqual([{ kind: 'sdk_line', text: readSaid }])
})
