// The oldest Bun Talos supports: the number, the comparison, and the words a person on an older Bun sees (installer, update,
// doctor and the bridge's own start all use these).
import { describe, expect, test } from 'bun:test'
import { bunDoctorRow } from '../src/bun-floor.ts'

describe('the Bun floor', () => {
  test('the doctor row: ok for a new enough Bun; FAIL for an older one, with the same upgrade lines under it', () => {
    expect(bunDoctorRow('1.4.4')).toEqual({ level: 'ok', detail: '1.4.4 (needs 1.4.4 or newer)' })
    expect(bunDoctorRow('1.3.11')).toEqual({
      level: 'FAIL',
      detail: [
        '1.3.11 (needs 1.4.4 or newer). Upgrade it, then restart the agent:',
        '      macOS or Linux (or a WSL distro you set up yourself): bun upgrade (no Bun at all: curl -fsSL https://bun.sh/install | bash)',
        '      Windows, set up with Talos Setup: download the newest Talos Setup and open it; it installs the Bun Talos needs in its WSL distro',
      ].join('\n'),
    })
  })
})
