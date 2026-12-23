// `session_opts.ops_read` is a Mac-only, high-risk, per-thread option: its row sits in the one settings table, and no
// agent or phone path reaches it.
import { describe, expect, test } from 'vitest'
import {
  AGENT_CONFIG_REFUSED,
  AGENT_SETTING_PATHS,
  PHONE_PATCH_ENTRIES,
  THREAD_SESSION_OPT_ROWS,
  ThreadSessionOpts,
  ThreadSessionOptsStrict,
  threadOptsIssue,
} from '../src/index.ts'

describe('ops_read in the settings table', () => {
  test('its row is Mac-only (risk mac), off by default and not an agent setting', () => {
    expect(THREAD_SESSION_OPT_ROWS.ops_read).toMatchObject({ phone: false, agent: false, risk: 'mac', default: false })
    expect(AGENT_SETTING_PATHS.some((p) => p.includes('ops_read'))).toBe(false)
    // the agent may propose a thread's own fields (app-control), never this option: it is refused by its full path
    expect(AGENT_CONFIG_REFUSED as readonly string[]).toContain('threads.session_opts.ops_read')
    expect(PHONE_PATCH_ENTRIES.some((p) => p.includes('ops_read'))).toBe(false)
  })
  test('the schema reads and checks it as an optional boolean; junk reads as absent', () => {
    expect(ThreadSessionOpts.parse({ ops_read: true }).ops_read).toBe(true)
    expect(ThreadSessionOpts.parse({}).ops_read).toBeUndefined()
    expect(ThreadSessionOpts.parse({ ops_read: 'yes' }).ops_read).toBeUndefined()
    expect(ThreadSessionOptsStrict.safeParse({ ops_read: true }).success).toBe(true)
    expect(ThreadSessionOptsStrict.safeParse({ ops_read: 'yes' }).success).toBe(false)
  })
  test('threadOptsIssue names a thread that turns it on, and nothing else', () => {
    const t = (ops_read?: unknown) => ({ id: 'a', session_opts: ops_read === undefined ? {} : { ops_read } })
    expect(threadOptsIssue({ threads: [t()] }, { threads: [t(true)] })).toMatch(/ops_read/)
    expect(threadOptsIssue({ threads: [] }, { threads: [t(true)] })).toMatch(/ops_read/)
    expect(threadOptsIssue({ threads: [t(true)] }, { threads: [t(true)] })).toBeNull()
    expect(threadOptsIssue({ threads: [t(true)] }, { threads: [t(false)] })).toBeNull()
    expect(threadOptsIssue({ threads: [t()] }, { threads: [t()] })).toBeNull()
  })
})
