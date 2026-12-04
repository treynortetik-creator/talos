// A thread with its own session is not Main's: the mod (Main's) never runs its commands, they are typed into its session, and
// the app sends a typed command only to a Mac whose bridge lists session-type-command/1.
import { SESSION_TYPE_COMMAND_FEATURE } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { commandBlock } from '../../src/features/session/logic.ts'
import { createSessionController, type SessionController } from '../../src/features/session/store.ts'
import { setup } from '../cards/helpers.tsx'

const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms))
const controls = (c: ReturnType<typeof setup>) => c.sent.filter((f) => f.type === 'session.control')

async function started(): Promise<{ client: ReturnType<typeof setup>; ctl: SessionController }> {
  const client = setup({})
  const ctl = createSessionController(client)
  ctl.start()
  await wait()
  return { client, ctl }
}

/** Gives `id` its own session (and a sub-thread of it), the way the Mac's config says so. */
function giveOwnSession(client: ReturnType<typeof setup>, id: string) {
  client.store.setState((s) => {
    const config = s.config
    if (!config) return s
    const base = config.threads[0]
    if (!base) return s
    const threads = [
      ...config.threads,
      { ...base, id, name: id, kind: 'chat' as const, session: 'dedicated' as const },
      { ...base, id: `${id}-sub`, name: `${id}-sub`, kind: 'chat' as const, parent_id: id },
    ]
    return { config: { ...config, dedicated: { enabled: true }, threads } as never }
  })
}

describe('a thread with its own session', () => {
  it("is typed into, even with the mod online; Main's threads still use the mod", async () => {
    const { client, ctl } = await started()
    giveOwnSession(client, 'work')
    expect(ctl.store.getState().modOnline).toBe(true)
    expect(ctl.ownSession('general')).toBe(false)
    expect(ctl.ownSession('work')).toBe(true)
    expect(ctl.ownSession('work-sub')).toBe(true)
    await ctl.runPalette('work', { source: 'builtin', name: 'compact', args: '' })
    await ctl.runPalette('work-sub', { source: 'builtin', name: 'context', args: '' })
    await ctl.runPalette('general', { source: 'builtin', name: 'compact', args: '' })
    expect(controls(client).map((f) => [f.thread_id, f.action])).toEqual([
      ['work', 'type_command'],
      ['work-sub', 'type_command'],
      ['general', 'compact'],
    ])
  })

  it('the badge says which: typed for its own session, Runs here for Main', async () => {
    const { client, ctl } = await started()
    giveOwnSession(client, 'work')
    const compact = ctl.store.getState().inventory?.commands.find((c) => c.name === 'compact')
    if (!compact) throw new Error('no /compact in the fake list')
    expect(commandBlock(compact, ctl.store.getState().modOnline && !ctl.ownSession('general')).badge).toBe('Runs here')
    expect(commandBlock(compact, ctl.store.getState().modOnline && !ctl.ownSession('work')).badge).toBe(
      'Typed into the session',
    )
  })
})

describe('a Mac whose bridge is too old', () => {
  it('shows "Your Mac needs the update to run this here" and sends nothing', async () => {
    const { client, ctl } = await started()
    client.store.setState((s) => ({
      presence: {
        ...s.presence,
        features: (s.presence.features ?? []).filter((f) => f !== SESSION_TYPE_COMMAND_FEATURE),
      },
    }))
    const o = await ctl.runPalette('general', { source: 'builtin', name: 'permissions', args: '' })
    expect(o).toMatchObject({ kind: 'error', local: true, text: 'Your Mac needs the update to run this here' })
    expect(controls(client)).toEqual([])
    // what the mod runs is not typed, so it still goes
    await ctl.runPalette('general', { source: 'builtin', name: 'compact', args: '' })
    expect(controls(client).map((f) => f.action)).toEqual(['compact'])
  })

  it('a bridge that lists it gets the signed type_command', async () => {
    const { client, ctl } = await started()
    await ctl.runPalette('general', { source: 'builtin', name: 'permissions', args: '' })
    expect(controls(client)[0]).toMatchObject({ action: 'type_command', command: 'permissions', source: 'builtin' })
  })
})
