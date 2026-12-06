// Fleet messages (peer.ts, channel-meta.ts, settings-table.ts): the wire shape, the note's trust, and the two owner-only marks.
import { describe, expect, test } from 'vitest'
import {
  AGENT_CONFIG_REFUSED,
  AGENT_SETTING_PATHS,
  ChannelMeta,
  FLEET_MODES,
  HIGH_RISK_SETTING_PATHS,
  newFleetJobId,
  newPeerMessageId,
  PEER_KIND_FLEET,
  PeerConfig,
  PHONE_PATCH_ENTRIES,
  parsePeerMessage,
  THREAD_SESSION_OPT_ROWS,
  ThreadSessionOpts,
  threadOptsIssue,
} from '../src/index.ts'

const base = () => ({
  v: 1,
  id: newPeerMessageId(),
  from: 'linked',
  label: 'TASK',
  text: 'do it',
  chain: 0,
  from_peer_task: false,
  sent_at: new Date().toISOString(),
})

describe('a fleet message on the wire', () => {
  test('carries kind=fleet and a job id, and parses', () => {
    const job = newFleetJobId()
    const r = parsePeerMessage({ ...base(), kind: PEER_KIND_FLEET, job })
    expect(r.success).toBe(true)
    expect(job).toMatch(/^fj_[0-9A-HJKMNP-TV-Z]{26}$/)
  })
  test('a fleet message without a job, a job without kind=fleet, a bad job id and a fleet message with no label are refused', () => {
    expect(parsePeerMessage({ ...base(), kind: 'fleet' }).success).toBe(false)
    expect(parsePeerMessage({ ...base(), job: newFleetJobId() }).success).toBe(false)
    expect(parsePeerMessage({ ...base(), kind: 'fleet', job: 'fj_nope' }).success).toBe(false)
    const { label: _l, ...noLabel } = base()
    expect(parsePeerMessage({ ...noLabel, kind: 'fleet', job: newFleetJobId() }).success).toBe(false)
  })
  test('an ordinary message is unchanged, and an unknown kind is still refused', () => {
    expect(parsePeerMessage(base()).success).toBe(true)
    expect(parsePeerMessage({ ...base(), kind: 'other', job: newFleetJobId() }).success).toBe(false)
  })
  test('a peer link is fleet only when the owner wrote true', () => {
    const url = 'https://x.example.com/hook/peer/cn_x'
    expect(PeerConfig.parse({ name: 'beta', url, fleet: true }).fleet).toBe(true)
    expect(PeerConfig.parse({ name: 'beta', url }).fleet).toBeUndefined()
    expect(PeerConfig.parse({ name: 'beta', url, fleet: 'yes' }).fleet).toBeUndefined()
  })
})

describe('the fleet note for the agent', () => {
  const meta = (over: Record<string, string | undefined>) => ({
    chat_id: 'trip',
    thread_id: 'trip',
    thread_name: 'Trip',
    message_id: newPeerMessageId(),
    ts: new Date().toISOString(),
    kind: 'fleet',
    trust: 'agent',
    fleet_from: 'beta',
    fleet_job: newFleetJobId(),
    fleet_type: 'TASK',
    ...over,
  })
  test('is trust=agent with its three keys', () => {
    expect(ChannelMeta.safeParse(meta({})).success).toBe(true)
  })
  test('is never the owner, outside text or the system, and needs its keys', () => {
    for (const trust of ['owner', 'external', 'system'])
      expect(ChannelMeta.safeParse(meta({ trust })).success).toBe(false)
    expect(ChannelMeta.safeParse(meta({ fleet_job: undefined })).success).toBe(false)
  })
  test('the fleet keys mean nothing on any other kind', () => {
    expect(ChannelMeta.safeParse(meta({ kind: 'handoff' })).success).toBe(false)
  })
})

describe('fleet_lead is the owner’s alone', () => {
  test('its row is Mac-only, in the registry view, and no agent or phone path reaches it', () => {
    expect(THREAD_SESSION_OPT_ROWS.fleet_lead).toMatchObject({ phone: false, agent: false, risk: 'mac' })
    expect(HIGH_RISK_SETTING_PATHS).toContain('threads.session_opts.fleet_lead')
    expect(AGENT_SETTING_PATHS.some((p) => p.includes('fleet_lead'))).toBe(false)
    expect(AGENT_CONFIG_REFUSED as readonly string[]).toContain('threads.session_opts.fleet_lead')
    expect(PHONE_PATCH_ENTRIES.some((p) => p.includes('fleet_lead'))).toBe(false)
  })
  test('is read as true only when it is true, and a patch cannot turn it on', () => {
    expect(ThreadSessionOpts.parse({ fleet_lead: true }).fleet_lead).toBe(true)
    expect(ThreadSessionOpts.parse({ fleet_lead: 'yes' }).fleet_lead).toBeUndefined()
    const t = (fleet_lead?: unknown) => ({ id: 'a', session_opts: fleet_lead === undefined ? {} : { fleet_lead } })
    expect(threadOptsIssue({ threads: [t()] }, { threads: [t(true)] })).toMatch(/fleet_lead/)
    expect(threadOptsIssue({ threads: [t(true)] }, { threads: [t(true)] })).toBeNull()
    expect(threadOptsIssue({ threads: [t(true)] }, { threads: [t(false)] })).toBeNull()
  })
})

describe('the caller’s mode limit on a fleet TASK', () => {
  const base = {
    v: 1,
    id: newPeerMessageId(),
    from: 'linked',
    text: 'Do it.',
    chain: 0,
    from_peer_task: false,
    sent_at: '2026-12-04T10:00:00.000Z',
    kind: 'fleet',
    job: newFleetJobId(),
    label: 'TASK',
  }
  test('a fleet TASK may carry one of the six modes', () => {
    for (const m of FLEET_MODES) expect(parsePeerMessage({ ...base, mode_limit: m }).success, m).toBe(true)
    expect(parsePeerMessage(base).success).toBe(true) // absent parses: the receiver refuses it with its own words
  })
  test('an unknown, mis-cased or non-string mode is refused', () => {
    for (const m of ['root', 'Default', 'manual', '', 3, null, ['plan']])
      expect(parsePeerMessage({ ...base, mode_limit: m }).success, JSON.stringify(m)).toBe(false)
  })
  test('only a fleet TASK carries one: not a RESULT, a BLOCK or an ordinary message', () => {
    expect(parsePeerMessage({ ...base, label: 'RESULT', mode_limit: 'plan' }).success).toBe(false)
    expect(parsePeerMessage({ ...base, label: 'BLOCK', mode_limit: 'plan' }).success).toBe(false)
    const { kind: _k, job: _j, ...plain } = base
    expect(parsePeerMessage({ ...plain, mode_limit: 'plan' }).success).toBe(false)
  })
})
