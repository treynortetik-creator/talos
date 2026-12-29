import { expect, test } from 'bun:test'
import { ChronosAdapter } from '../../src/schedules/chronos-adapter.ts'

test('scheduled commands get the Mac account without inherited secrets or time zone', () => {
  const adapter = new ChronosAdapter({
    bin: 'chronos',
    timeoutMs: 20000,
    env: { path: '/usr/bin:/bin', home: '/nohome/alex' },
    inherit: {
      USER: 'impostor',
      LOGNAME: 'impostor',
      TZ: 'Pacific/Kiritimati',
      TALOS_RELAY_TOKEN: 'private',
      ANTHROPIC_API_KEY: 'private',
      CLAUDE_CONFIG_DIR: '/private',
      XDG_CONFIG_HOME: '/private',
    },
  })
  try {
    const e = adapter['env']()
    expect(e.USER).toBeTruthy()
    expect(e.USER).not.toBe('impostor')
    expect(e.LOGNAME).toBe(e.USER)
    expect(e.HOME).toBe('/nohome/alex')
    for (const key of ['TZ', 'TALOS_RELAY_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME'])
      expect(e[key]).toBeUndefined()
  } finally {
    adapter.close()
  }
})
