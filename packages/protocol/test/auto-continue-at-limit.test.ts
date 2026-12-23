// The owner's "continue at the usage limit" setting (config.json `auto_continue_at_limit`): Claude Code's own wait-then-continue
// at a usage limit. Its default is ONE constant, and anything unreadable reads as that default.
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import { AgentConfig, AUTO_CONTINUE_AT_LIMIT_DEFAULT } from '../src/index.ts'

const base = {
  version: 1,
  rev: 0,
  agent: {},
  owner: {},
  threads: defaultConfig.threads,
  default_thread: 'general',
  timezone: 'UTC',
  notifications: {},
  work: {},
  voice_notes: {},
}

describe('auto_continue_at_limit', () => {
  it.each([['yes'], [0], [1], [null], [{}], [[]]])('junk %j reads as the default, and the file still loads', (junk) => {
    const c = AgentConfig.parse({ ...base, auto_continue_at_limit: junk })
    expect(c.auto_continue_at_limit).toBe(AUTO_CONTINUE_AT_LIMIT_DEFAULT)
    expect(c.default_thread).toBe('general')
  })
})
