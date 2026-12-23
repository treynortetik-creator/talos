// m5/app-control: every settings row has a risk, the agent rule is on for the rows the owner listed, and thread operations
// (create, rename, topic, icon, alerts, own session, archive) are paths of config_propose with an old and a new value.
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import {
  AGENT_ALWAYS_CARD_PHRASE,
  AGENT_SETTING_PATHS,
  AgentConfig,
  type AgentConfigT,
  agentConfigPatch,
  ConfigCardPayload,
  resolveConfigChanges,
  riskOfChange,
  riskOfPath,
  SETTINGS_TABLE,
  type SettingRow,
  THREAD_FIELD_RULES,
  undoText,
  verifyConfigPayload,
} from '../src/index.ts'

const thread = (id: string, kind: 'fixed' | 'agent' | 'system', extra: Record<string, unknown> = {}) => ({
  id,
  name: id[0]?.toUpperCase() + id.slice(1),
  kind,
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...extra,
})
const config = (extra: Record<string, unknown> = {}): AgentConfigT =>
  AgentConfig.parse({
    ...defaultConfig,
    threads: [
      ...defaultConfig.threads,
      thread('trip', 'agent', { name: 'Trip', topic: 'Flights and hotels' }),
      thread('garden', 'agent'),
    ],
    ...extra,
  })

const rows = Object.entries(SETTINGS_TABLE) as Array<[string, SettingRow]>

describe('every settings row has a risk', () => {
  it('mac rows are the ones the agent must never set; none of them is an agent row', () => {
    const mac = rows.filter(([, r]) => r.risk === 'mac').map(([p]) => p)
    expect(mac).toEqual([
      'permission_relay',
      'trust_mode',
      'bug_webhook_url',
      'bug_webhook_host',
      'slack_reply',
      'peers',
      'deleted_threads',
    ])
    for (const [path, r] of rows) if (r.risk === 'mac') expect(r.agent, path).toBe(false)
  })

  it('the agent rows are the ones the owner listed (2026-11-14: all but who he is and what is connected), and these are high', () => {
    expect([...AGENT_SETTING_PATHS]).toEqual([
      'agent.name',
      'owner.display_name',
      'threads',
      'default_thread',
      'timezone',
      'quiet_window',
      'notifications.master',
      'notifications.show_thread_names',
      'voice_notes.reply_with_voice',
      'voice_notes.driving_until',
      'work.thread',
      'work.label',
      'work.ask_note',
      'session_models',
      'memory_browser',
      'media_keep_days',
      'always_allow',
      'dev.thread_fence',
      'dev.note_lookup',
      'os_sandbox',
      'auto_continue_at_limit',
      'settings_lock',
      'dedicated',
      'theme',
      'sdk_default',
      'auto_update',
      'unstick_main',
      'keep_awake_on_ac',
    ])
    const high = rows.filter(([, r]) => r.agent && r.risk === 'high').map(([p]) => p)
    expect(high).toEqual([
      'default_thread',
      'timezone',
      'notifications.master',
      'notifications.show_thread_names',
      'work.thread',
      'always_allow',
      'dev.thread_fence',
      'os_sandbox',
      'dedicated',
      'theme',
      'sdk_default',
      'auto_update',
    ])
  })

  it('the thread fields carry a risk too: archive, the own-session switch and the parent are high, the rest low', () => {
    const risks = Object.fromEntries(Object.entries(THREAD_FIELD_RULES).map(([k, v]) => [k, v.risk]))
    expect(risks).toEqual({
      name: 'low',
      topic: 'low',
      icon: 'low',
      notify: 'low',
      session: 'high',
      archived: 'high',
      parent: 'high',
      idle_park_min: 'low',
      color: 'low',
      effort: 'low',
      compact_window: 'low',
      model: 'high',
      mcp_allow: 'high',
      'session_opts.cwd': 'high',
      plugins: 'high',
    })
  })
})

describe('thread operations as proposals', () => {
  const cfg = config()
  const ok = (raw: unknown, c = cfg, opts?: { thread?: string }) => {
    const r = resolveConfigChanges(raw, c, opts)
    if (!r.ok) throw new Error(r.error)
    return r.changes
  }
  const refused = (raw: unknown, c = cfg, opts?: { thread?: string }) => {
    const r = resolveConfigChanges(raw, c, opts)
    expect(r.ok, JSON.stringify(raw)).toBe(false)
    return r.ok ? '' : r.error
  }

  it('a value that is already set, a bad value and an unknown field are refused', () => {
    expect(refused([{ path: 'threads.trip.name', value: 'Trip' }])).toMatch(/already that value/)
    expect(refused([{ path: 'threads.trip.name', value: '' }])).toBeTruthy()
    expect(refused([{ path: 'threads.trip.name', value: 'x'.repeat(41) }])).toBeTruthy()
    expect(refused([{ path: 'threads.trip.notify', value: 'loud' }])).toBeTruthy()
    for (const field of [
      'kind',
      'order',
      'session_opts',
      'created_at',
      'id',
      'voice_context',
      'session_opts.model',
      'session_opts.cwd.x',
    ])
      expect(refused([{ path: `threads.trip.${field}`, value: 'x' }]), field).toMatch(/not a setting you may propose/)
    expect(refused([{ path: 'threads', value: [] }])).toMatch(/not a setting you may propose/)
  })

  it('an unknown, system or main-front-door thread is refused where it cannot be changed', () => {
    expect(refused([{ path: 'threads.nope.name', value: 'X' }])).toMatch(/Unknown thread/)
    expect(refused([{ path: 'threads.inbox.name', value: 'X' }])).toMatch(/system thread/)
    expect(refused([{ path: 'threads.general.session', value: 'dedicated' }])).toBeTruthy() // main's front door
  })

  it('archive: agent threads only, never the default thread; the old value is "not archived"', () => {
    expect(ok([{ path: 'threads.trip.archived', value: true }])[0]).toEqual({
      path: 'threads.trip.archived',
      old: false,
      new: true,
    })
    expect(refused([{ path: 'threads.general.archived', value: true }])).toMatch(/agent thread|default/)
    const asDefault = config({ default_thread: 'trip' })
    expect(refused([{ path: 'threads.trip.archived', value: true }], asDefault)).toMatch(/default thread/)
  })

  it('a thread session may touch its own thread only', () => {
    expect(ok([{ path: 'threads.trip.name', value: 'Travel' }], cfg, { thread: 'trip' })).toHaveLength(1)
    // never its own archiving, session, folder, model or MCP list (the thread-setup tests cover the rest)
    expect(refused([{ path: 'threads.trip.archived', value: true }], cfg, { thread: 'trip' })).toMatch(
      /thread's archived/,
    )
    expect(refused([{ path: 'threads.garden.name', value: 'Plants' }], cfg, { thread: 'trip' })).toMatch(/own thread/)
    expect(
      refused(
        [
          { path: 'threads.trip.name', value: 'Travel' },
          { path: 'threads.garden.name', value: 'Plants' },
        ],
        cfg,
        { thread: 'trip' },
      ),
    ).toMatch(/own thread/)
    expect(refused([{ path: 'timezone', value: 'Europe/Paris' }], cfg, { thread: 'trip' })).toMatch(/own thread/)
    expect(refused([{ path: 'threads.errands', value: { name: 'Errands' } }], cfg, { thread: 'trip' })).toMatch(
      /under it/,
    )
  })

  it('the patch for thread changes carries the whole threads list, so no other thread is lost', () => {
    const changes = ok([
      { path: 'threads.trip.name', value: 'Travel' },
      { path: 'threads.trip.topic', value: '' },
      { path: 'threads.garden.archived', value: true },
    ])
    const patch = agentConfigPatch(changes, cfg, '2026-11-09T10:00:00.000Z') as {
      threads: Array<Record<string, unknown>>
    }
    expect(patch.threads.map((t) => t.id)).toEqual(['general', 'inbox', 'trip', 'garden'])
    const trip = patch.threads.find((t) => t.id === 'trip')
    expect(trip?.name).toBe('Travel')
    expect(trip?.topic).toBeNull() // null clears the key in a threads patch
    expect(patch.threads.find((t) => t.id === 'garden')?.archived).toBe(true)
    expect(patch.threads.find((t) => t.id === 'general')?.name).toBe('General')
  })

  it('the bound payload is checked again at apply: thread paths verify, stale values and forged paths do not', () => {
    const changes = ok([{ path: 'threads.trip.name', value: 'Travel' }])
    const payload = { v: 1, base_rev: 0, reason: 'x', changes }
    expect(ConfigCardPayload.safeParse(payload).success).toBe(true)
    const v = verifyConfigPayload(payload, cfg)
    expect(v.ok).toBe(true)
    // renamed elsewhere since the card was drawn
    const moved = config({ threads: cfg.threads.map((t) => (t.id === 'trip' ? { ...t, name: 'Holiday' } : t)) })
    const stale = verifyConfigPayload(payload, moved)
    expect(stale.ok).toBe(false)
    expect(stale.ok ? '' : stale.error).toMatch(/changed since this card was drawn/)
    for (const path of [
      'threads',
      'threads.trip.kind',
      'threads.trip.session_opts',
      'permission_relay',
      'trust_mode',
    ]) {
      const forged = { ...payload, changes: [{ path, old: 'x', new: 'y' }] }
      expect(ConfigCardPayload.safeParse(forged).success && verifyConfigPayload(forged, cfg).ok, path).toBe(false)
    }
  })
})

describe('follow-ups from the review of ffd0e721', () => {
  const cfg = config()
  const ok = (raw: unknown, c = cfg) => {
    const r = resolveConfigChanges(raw, c)
    if (!r.ok) throw new Error(r.error)
    return r.changes
  }
  const refused = (raw: unknown, c = cfg) => {
    const r = resolveConfigChanges(raw, c)
    expect(r.ok, JSON.stringify(raw)).toBe(false)
    return r.ok ? '' : r.error
  }

  it('1. alerts off, or any alerts change on the default thread, is high; the rest stays low', () => {
    const risk = (path: string, value: unknown, c = cfg) => riskOfChange({ path, new: value }, c)
    expect(risk('threads.trip.notify', 'off')).toBe('high')
    expect(risk('threads.general.notify', 'needs_you')).toBe('high') // the default thread
    expect(risk('threads.trip.notify', 'needs_you')).toBe('low')
    expect(risk('threads.trip.notify', 'all')).toBe('low')
    expect(risk('threads.trip.notify', 'needs_you', config({ default_thread: 'trip' }))).toBe('high')
    expect(risk('threads.trip.name', 'Travel')).toBe('low')
    expect(risk('threads.trip.archived', true)).toBe('high')
    expect(risk('permission_relay', true)).toBeUndefined()
    // the static risk of the path is the base one; the words the agent is told name the high cases
    expect(riskOfPath('threads.trip.notify')).toBe('low')
    expect(AGENT_ALWAYS_CARD_PHRASE).toMatch(/alerts off/)
  })

  it('1b. setting or moving quiet hours is high, and so is the timezone; turning quiet hours off stays low', () => {
    const risk = (path: string, value: unknown, c = cfg) => riskOfChange({ path, new: value }, c)
    const quiet = config({ quiet_window: { start: '22:00', end: '07:00' } })
    expect(risk('quiet_window', { start: '00:00', end: '23:59' })).toBe('high')
    expect(risk('quiet_window', { start: '23:00', end: '06:00' }, quiet)).toBe('high')
    expect(risk('quiet_window', null, quiet)).toBe('low')
    // a zone moved first would make a later quiet-hours card land at other hours: the timezone is always a card
    expect(risk('timezone', 'Asia/Tokyo')).toBe('high')
    expect(risk('timezone', 'Asia/Tokyo', quiet)).toBe('high')
    expect(riskOfPath('quiet_window')).toBe('low')
    expect(AGENT_ALWAYS_CARD_PHRASE).toMatch(/setting quiet hours/)
    expect(AGENT_ALWAYS_CARD_PHRASE).toMatch(/timezone/)
  })

  it('2b. archiving a dedicated thread names the session it switches off, on the card and in the undo', () => {
    const c = config({
      dedicated: { enabled: true },
      threads: [...defaultConfig.threads, thread('trip', 'agent', { session: 'dedicated' })],
    })
    const changes = ok([{ path: 'threads.trip.archived', value: true }], c)
    expect(changes).toEqual([
      { path: 'threads.trip.archived', old: false, new: true },
      { path: 'threads.trip.session', old: 'dedicated', new: 'shared' },
    ])
    expect(undoText(changes)).toContain('Thread trip own session back to dedicated')
    // a shared thread gets no extra line, and the extra line counts toward the six
    expect(ok([{ path: 'threads.garden.archived', value: true }])).toHaveLength(1)
    const agentsDedicated = config({
      dedicated: { enabled: true },
      threads: [
        ...defaultConfig.threads,
        ...['a', 'b', 'c', 'd', 'e', 'f'].map((id) => thread(id, 'agent', { session: 'dedicated' })),
      ],
    })
    expect(
      refused(
        ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ path: `threads.${id}.archived`, value: true })),
        agentsDedicated,
      ),
    ).toMatch(/At most 6/)
    // it applies: the patch writes both, and the apply-time check accepts the card as drawn
    const payload = { v: 1, base_rev: 0, reason: 'x', changes }
    const v = verifyConfigPayload(payload, c)
    expect(v.ok).toBe(true)
    const patch = v.ok ? (v.patch as { threads: Array<Record<string, unknown>> }) : { threads: [] }
    expect(patch.threads.find((t) => t.id === 'trip')).toMatchObject({ archived: true, session: 'shared' })
  })
})
