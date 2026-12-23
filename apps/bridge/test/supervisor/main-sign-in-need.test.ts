// Main (SDK) needs a sign-in (#2440): what sets the status file's one field, what ends it, and what a restart of the helper keeps.
import { afterEach, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SdkMessage } from '../../src/sdk-thread/port.ts'
import { MAIN_SIGNIN_NEEDED_FILE, MainSignInNeed } from '../../src/supervisor/main-sign-in-need.ts'
import { mainSignInLook } from '../../src/supervisor/signin-wiring.ts'

const roots: string[] = []
afterEach(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true })
})

const msg = (over: Record<string, unknown>) =>
  ({ type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-x', content: [] }, ...over }) as SdkMessage
const failed = msg({ error: 'authentication_failed', message: { model: '<synthetic>', content: [] } })

function world() {
  const home = mkdtempSync(join(tmpdir(), 'talos-signin-need-'))
  roots.push(home)
  const login = { stamp: 'old' as string | null, signedIn: true as boolean | null, now: 0 }
  const open = () =>
    new MainSignInNeed(home, {
      stamp: () => login.stamp,
      signedIn: async () => login.signedIn,
      now: () => login.now,
      audit: () => {},
    })
  const look = async (need: MainSignInNeed) => {
    login.now += 60
    need.look()
    await need.settled()
  }
  return { home, login, open, look, file: join(home, MAIN_SIGNIN_NEEDED_FILE) }
}
const needed = (n: MainSignInNeed) => n.status(false).claudeSignInNeeded === true

it('ends only when the stamp changed and the account says signed in', async () => {
  const w = world()
  const need = w.open()
  need.message(failed)
  await w.look(need) // the account says signed in, as it does for a revoked token
  await w.look(need)
  expect(needed(need)).toBe(true)
  w.login.stamp = 'new'
  w.login.signedIn = false
  await w.look(need)
  expect(needed(need)).toBe(true)
  w.login.signedIn = true
  await w.look(need)
  expect(needed(need)).toBe(false)
})

it('with no keychain item at the failure (after a logout), the sign-in that creates it ends it', async () => {
  const w = world()
  let item: { code: number; stdout: string } = { code: 44, stdout: '' } // `security`: item not found
  const { stamp } = mainSignInLook(
    () => ({}),
    () => null,
    async () => item,
  )
  const need = new MainSignInNeed(w.home, {
    stamp,
    signedIn: async () => true,
    now: () => w.login.now,
    audit: () => {},
  })
  need.message(failed)
  await w.look(need)
  item = { code: 1, stdout: '' } // any other failure says nothing
  expect(await stamp()).toBeNull()
  await w.look(need)
  expect(needed(need)).toBe(true)
  item = { code: 0, stdout: '    "mdat"<timedate>=0x32303236313232323030303030305A00  "20261222000000Z\\000"\n' }
  await w.look(need)
  expect(needed(need)).toBe(false)
})

it('reads the login of the config folder Main runs with, never the plain one; with no environment read yet, nothing', async () => {
  const asked: string[] = []
  const run = async (_file: string, args: string[]) => {
    asked.push(args[2] ?? '')
    return { code: 44, stdout: '' }
  }
  const stampFor = (env: Record<string, string> | null) =>
    mainSignInLook(
      () => env,
      () => null,
      run,
    ).stamp()
  await stampFor({})
  await stampFor({ CLAUDE_CONFIG_DIR: '' })
  await stampFor({ CLAUDE_CONFIG_DIR: '/Users/alex/.claude-two' })
  // the suffix as Claude Code makes it: `printf %s /Users/alex/.claude-two | shasum -a 256 | cut -c1-8`
  expect(asked).toEqual(['Claude Code-credentials', 'Claude Code-credentials', 'Claude Code-credentials-7b2b716b'])
  expect(await stampFor(null)).toBeNull()
  expect(asked).toHaveLength(3)
})

it('a result Claude refused with a 401 sets it too, without a refused reply before it; another failed result does not', () => {
  const need = world().open()
  const result = (over: object) => ({ type: 'result', subtype: 'success', is_error: true, ...over }) as never
  need.message(result({ api_error_status: 500 }))
  expect(needed(need)).toBe(false)
  need.message(result({ api_error_status: 401 }))
  expect(needed(need)).toBe(true)
})

it('a synthetic notice or a subagent does not end it; a real answer of Main does', () => {
  const need = world().open()
  need.message(failed)
  need.message(msg({ message: { model: '<synthetic>', content: [] } }))
  need.message(msg({ parent_tool_use_id: 'toolu_1' }))
  expect(needed(need)).toBe(true)
  need.message(msg({}))
  expect(needed(need)).toBe(false)
})

it('survives a restart of the helper in a private file while the stamp is the same; a changed stamp or a damaged file drop it', async () => {
  const w = world()
  const first = w.open()
  first.message(failed)
  await w.look(first)
  expect(statSync(w.file).mode & 0o777).toBe(0o600)
  expect(JSON.parse(readFileSync(w.file, 'utf8'))).toEqual({ v: 1, stamp: 'old' })

  const second = w.open()
  await w.look(second)
  expect(needed(second)).toBe(true)

  w.login.stamp = 'new' // while the helper was away
  w.login.signedIn = null
  const third = w.open()
  await w.look(third)
  expect(needed(third)).toBe(false)

  for (const damaged of ['{"v":1,', 'null', '{"v":1,"stamp":7}']) {
    writeFileSync(w.file, damaged)
    expect(needed(w.open())).toBe(false)
  }
})
