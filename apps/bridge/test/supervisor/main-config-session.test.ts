// On a Mac's app home the app keeps Main's real session in desktop.json; supervisor.json can be stale. The SDK start resumes the app's.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { desktopJsonPath } from '../../src/app-managed.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import { macAppHome, readSupervisorConfig } from '../../src/supervisor/main-config.ts'

const STALE = '4d9bbf43-1111-4222-8333-444444444444'
const STALE_PREV = '0a0a0a0a-1111-4222-8333-444444444444'
const REAL = 'ef058376-aaaa-4bbb-8ccc-dddddddddddd'
const REAL_PREV = 'bbbbbbbb-aaaa-4bbb-8ccc-dddddddddddd'

const dirs: string[] = []
const was = superviseHost.platform
afterEach(() => {
  superviseHost.platform = was
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function world(session: unknown, opts: { appHome?: boolean; desktop?: boolean } = {}) {
  const user = mkdtempSync(join(tmpdir(), 'main-cfg-session-'))
  dirs.push(user)
  const home = opts.appHome === false ? join(user, 'fleet-home') : macAppHome(user)
  const agent = join(user, 'agent')
  mkdirSync(agent, { recursive: true })
  mkdirSync(home, { recursive: true })
  mkdirSync(join(user, 'Library', 'Application Support', 'Talos'), { recursive: true })
  writeFileSync(
    join(home, 'supervisor.json'),
    JSON.stringify({
      agent_dir: agent,
      main: { runtime: 'sdk' },
      session: { id: STALE, previous_ids: [STALE_PREV], conversation_seen: false },
    }),
  )
  if (opts.desktop !== false) writeFileSync(desktopJsonPath(user), JSON.stringify({ session }))
  return { user, home }
}
const read = (w: { user: string; home: string }) => readSupervisorConfig(w.home, w.user, undefined, () => {})

describe('Main’s session on a Mac', () => {
  it('the app’s desktop.json session wins on the app home: id, previous ids, and conversation_seen as the id it names', () => {
    superviseHost.platform = 'darwin'
    const seen = world({ id: REAL, previous_ids: [REAL_PREV], conversation_seen: REAL })
    expect(read(seen)).toMatchObject({
      session: { id: REAL, previousIds: [REAL_PREV], conversationSeen: true },
    })
    // conversation_seen names another id (or none): this session has not been seen
    expect(read(world({ id: REAL, conversation_seen: STALE }))).toMatchObject({
      session: { id: REAL, previousIds: [], conversationSeen: false },
    })
    expect(read(world({ id: REAL }))).toMatchObject({ session: { id: REAL, conversationSeen: false } })
  })

  it('a missing, unreadable or invalid desktop.json session falls back to supervisor.json', () => {
    superviseHost.platform = 'darwin'
    const fallback = { id: STALE, previousIds: [STALE_PREV], conversationSeen: false }
    expect(read(world({}, { desktop: false }))).toMatchObject({ session: fallback })
    expect(read(world(undefined))).toMatchObject({ session: fallback })
    expect(read(world({ id: null, conversation_seen: REAL }))).toMatchObject({ session: fallback })
    expect(read(world({ id: '--resume' }))).toMatchObject({ session: fallback })
    expect(read(world({ id: REAL.toUpperCase() }))).toMatchObject({ session: fallback })
    expect(read(world('not an object'))).toMatchObject({ session: fallback })
  })

  it('a desktop.json previous_ids with a bad entry or a bad conversation_seen never reaches argv', () => {
    superviseHost.platform = 'darwin'
    expect(read(world({ id: REAL, previous_ids: [REAL_PREV, '-x', 7], conversation_seen: 5 }))).toMatchObject({
      session: { id: REAL, previousIds: [REAL_PREV], conversationSeen: false },
    })
    expect(read(world({ id: REAL, previous_ids: 'nope' }))).toMatchObject({ session: { id: REAL, previousIds: [] } })
  })

  it('a home that is not the Mac app’s (a second home, or Linux) keeps supervisor.json', () => {
    const desktop = { id: REAL, previous_ids: [REAL_PREV], conversation_seen: REAL }
    const mine = { id: STALE, previousIds: [STALE_PREV], conversationSeen: false }
    superviseHost.platform = 'darwin'
    expect(read(world(desktop, { appHome: false }))).toMatchObject({ session: mine })
    superviseHost.platform = 'linux'
    expect(read(world(desktop))).toMatchObject({ session: mine })
  })
})
