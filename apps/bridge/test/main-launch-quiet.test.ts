import { describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { guardsFile, mainLaunchArgs, quietingNotices } from '../src/guards/main-launch.ts'

import { tempHome } from './helpers.ts'

const settingsOf = (args: string[]) => {
  const i = args.indexOf('--settings')
  expect(i).toBeGreaterThanOrEqual(0)
  const v = args[i + 1] as string
  return JSON.parse(v.startsWith('{') ? v : readFileSync(v, 'utf8')) as Record<string, unknown>
}

describe('Main launch settings hide the harmless notices', () => {
  test('with the guards installed, the launch file carries them and the guards stay', () => {
    const h = tempHome()
    mkdirSync(join(h, 'guards'), { recursive: true })
    writeFileSync(guardsFile(h), JSON.stringify({ hooks: { PreToolUse: [] }, permissions: { deny: ['Bash(rm:*)'] } }))
    const r = mainLaunchArgs([], h, { writableRoots: [], claudeDir: join(h, 'claude-dir'), userHome: h })
    const s = settingsOf(r.args)
    expect((s.permissions as { deny: string[] }).deny).toContain('Bash(rm:*)')
    expect(s.spinnerTipsEnabled).toBe(false)
  })

  test('no key answers a consent question for the owner', () => {
    const s = quietingNotices({})
    for (const k of [
      'skipDangerousModePermissionPrompt',
      'skipAutoPermissionPrompt',
      'enableAllProjectMcpServers',
      'autoCompactWindow',
    ])
      expect(k in s).toBe(false)
  })
})
