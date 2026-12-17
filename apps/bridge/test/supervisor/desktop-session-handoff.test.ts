// On the Mac app's own home Main's new session id and "conversation seen" are left for the app in desktop-session-handoff.json (the bridge
// never edits desktop.json). Linux and a second home on a Mac write none.
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DESKTOP_SESSION_HANDOFF_FILE, DesktopSessionHandoff } from '@talos-app/protocol'
import { desktopJsonPath } from '../../src/app-managed.ts'
import { markConversationSeen, saveSessionId } from '../../src/supervisor/cli.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import { macAppHome, readSupervisorConfig } from '../../src/supervisor/main-config.ts'

const OLD = 'ef058376-aaaa-4bbb-8ccc-dddddddddddd'
const OLD_PREV = 'bbbbbbbb-aaaa-4bbb-8ccc-dddddddddddd'
const NEW = '11111111-aaaa-4bbb-8ccc-dddddddddddd'
const NEWER = '22222222-aaaa-4bbb-8ccc-dddddddddddd'
const STALE = '4d9bbf43-1111-4222-8333-444444444444'

const dirs: string[] = []
const was = superviseHost.platform
afterEach(() => {
  superviseHost.platform = was
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function world(opts: { appHome?: boolean; platform?: string; seen?: boolean } = {}) {
  superviseHost.platform = (opts.platform ?? 'darwin') as NodeJS.Platform
  const user = mkdtempSync(join(tmpdir(), 'desk-handoff-'))
  dirs.push(user)
  const home = opts.appHome === false ? join(user, 'fleet-home') : macAppHome(user)
  mkdirSync(home, { recursive: true })
  mkdirSync(join(user, 'Library', 'Application Support', 'Talos'), { recursive: true })
  const agent = join(user, 'agent')
  mkdirSync(agent)
  writeFileSync(
    join(home, 'supervisor.json'),
    JSON.stringify({ agent_dir: agent, main: { runtime: 'sdk' }, session: { id: STALE, previous_ids: [] } }),
  )
  const desktop = JSON.stringify({
    session: { id: OLD, previous_ids: [OLD_PREV], ...(opts.seen ? { conversation_seen: OLD } : {}) },
  })
  writeFileSync(desktopJsonPath(user), desktop)
  return { user, home, desktop, file: join(home, DESKTOP_SESSION_HANDOFF_FILE) }
}
const handoff = (w: { file: string }) => DesktopSessionHandoff.parse(JSON.parse(readFileSync(w.file, 'utf8')))

describe('the session hand-off to the Mac app', () => {
  it('a new id on the app home: old id to previous_ids, no conversation yet, mode 0600, valid by the protocol schema', () => {
    const w = world()
    saveSessionId(w.home, NEW, w.user)
    expect(handoff(w)).toMatchObject({ v: 1, id: NEW, previous_ids: [OLD_PREV, OLD], conversation_seen: null })
    expect(statSync(w.file).mode & 0o777).toBe(0o600)
    // supervisor.json is still written, desktop.json is not touched
    expect(JSON.parse(readFileSync(join(w.home, 'supervisor.json'), 'utf8')).session.id).toBe(NEW)
    expect(readFileSync(desktopJsonPath(w.user), 'utf8')).toBe(w.desktop)
  })

  it('a hand-off that cannot be written is audited, and supervisor.json still gets the new id', () => {
    const w = world()
    mkdirSync(join(w.file, 'blocked'), { recursive: true }) // a folder where the file goes: the rename onto it fails
    saveSessionId(w.home, NEW, w.user)
    expect(JSON.parse(readFileSync(join(w.home, 'supervisor.json'), 'utf8')).session.id).toBe(NEW)
    const log = readFileSync(join(w.home, 'supervisor.log'), 'utf8')
    expect(log).toContain('"event":"session_handoff_write_failed"')
    markConversationSeen(w.home, NEW, w.user)
    expect(JSON.parse(readFileSync(join(w.home, 'supervisor.json'), 'utf8')).session.conversation_seen).toBe(true)
  })

  it('a newer id before the app took the first replaces it and keeps the chain', () => {
    const w = world()
    saveSessionId(w.home, NEW, w.user)
    saveSessionId(w.home, NEWER, w.user)
    expect(handoff(w)).toMatchObject({ id: NEWER, previous_ids: [OLD_PREV, OLD, NEW] })
  })

  it('conversation seen: set for the held id, and a pending id the app has not adopted is kept', () => {
    const w = world()
    markConversationSeen(w.home, OLD, w.user)
    expect(handoff(w)).toMatchObject({ id: OLD, previous_ids: [OLD_PREV], conversation_seen: OLD })
    const x = world()
    saveSessionId(x.home, NEW, x.user)
    markConversationSeen(x.home, NEW, x.user)
    expect(handoff(x)).toMatchObject({ id: NEW, previous_ids: [OLD_PREV, OLD], conversation_seen: NEW })
    // and the other way round: a new id after a seen mark drops the mark
    saveSessionId(x.home, NEWER, x.user)
    expect(handoff(x)).toMatchObject({ id: NEWER, previous_ids: [OLD_PREV, OLD, NEW], conversation_seen: null })
  })

  it('conversation seen for an id that is not the held one, or already seen, writes nothing', () => {
    const w = world()
    markConversationSeen(w.home, NEW, w.user)
    expect(existsSync(w.file)).toBe(false)
    const s = world({ seen: true })
    markConversationSeen(s.home, OLD, s.user)
    expect(existsSync(s.file)).toBe(false)
  })

  it('the same id again writes nothing', () => {
    const w = world()
    saveSessionId(w.home, OLD, w.user)
    expect(existsSync(w.file)).toBe(false)
  })

  it('Linux and a second home on a Mac write supervisor.json only', () => {
    for (const make of [() => world({ platform: 'linux' }), () => world({ appHome: false })]) {
      const w = make() // the platform is set as each world is made
      saveSessionId(w.home, NEW, w.user)
      markConversationSeen(w.home, NEW, w.user)
      expect(existsSync(w.file)).toBe(false)
      expect(JSON.parse(readFileSync(join(w.home, 'supervisor.json'), 'utf8')).session).toMatchObject({
        id: NEW,
        conversation_seen: true,
      })
    }
  })

  it('a missing desktop.json on the app home still hands over (the id falls back to supervisor.json)', () => {
    const w = world()
    rmSync(desktopJsonPath(w.user))
    saveSessionId(w.home, NEW, w.user)
    expect(handoff(w)).toMatchObject({ id: NEW, previous_ids: [STALE] })
    expect(existsSync(desktopJsonPath(w.user))).toBe(false)
    expect(readSupervisorConfig(w.home, w.user, undefined, () => {})).toMatchObject({ session: { id: NEW } })
  })

  it('reads the saved session while the desktop handoff is pending', async () => {
    const w = world()
    writeFileSync(desktopJsonPath(w.user), JSON.stringify({ ...JSON.parse(w.desktop), main: { runtime: 'sdk' } }))
    saveSessionId(w.home, NEW, w.user)
    expect(handoff(w).id).toBe(NEW)
    expect(readSupervisorConfig(w.home, w.user)).toMatchObject({ runtime: 'sdk', session: { id: NEW } })
    // once the app has consumed the handoff, desktop.json speaks again
    rmSync(w.file)
    expect(readSupervisorConfig(w.home, w.user)).toMatchObject({ session: { id: OLD } })
  })
})
