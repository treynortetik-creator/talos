// Issue 1439 on Main (0.1.24): Main's one `--settings` carries the same notice-hiding keys a thread session gets, so Claude Code's
// "Try the new fullscreen renderer?" offer is not shown to Main. A key the guards' file already holds stays as it is, and the owner's own
// `--settings` is left alone. None of the keys answers a consent question.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  guardsFile,
  mainLaunchArgs,
  mainLaunchPath,
  ownerQuietKeys,
  quietingNotices,
} from '../src/guards/main-launch.ts'
import { QUIET_NOTICE_SETTINGS } from '../src/supervisor/worker-quiet-settings.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const home = () => {
  const d = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'main-quiet-')))
  dirs.push(d)
  return d
}
// the owner's Claude Code folder is a temp one, so a test never reads the real settings of whoever runs it
const ioIn = (h: string) => ({ writableRoots: [] as string[], claudeDir: join(h, 'claude-dir'), userHome: h })
const settingsOf = (args: string[]) => {
  const i = args.indexOf('--settings')
  expect(i).toBeGreaterThanOrEqual(0)
  const v = args[i + 1] as string
  return JSON.parse(v.startsWith('{') ? v : readFileSync(v, 'utf8')) as Record<string, unknown>
}

describe('Main launch settings hide the harmless notices', () => {
  test('with no guards installed, the inline settings carry every quiet key', () => {
    const h = home()
    const s = settingsOf(mainLaunchArgs(['--x'], h, ioIn(h)).args)
    for (const [k, v] of Object.entries(QUIET_NOTICE_SETTINGS)) expect(s[k]).toEqual(v)
    expect(s.tui).toBe('default')
  })

  test('with the guards installed, the launch file carries them and the guards stay', () => {
    const h = home()
    mkdirSync(join(h, 'guards'), { recursive: true })
    writeFileSync(guardsFile(h), JSON.stringify({ hooks: { PreToolUse: [] }, permissions: { deny: ['Bash(rm:*)'] } }))
    const r = mainLaunchArgs(['--x'], h, ioIn(h))
    expect(r.args[1]).toBe(mainLaunchPath(h))
    const s = settingsOf(r.args)
    expect(s.tui).toBe('default')
    expect(s.feedbackSurveyRate).toBe(0)
    expect((s.permissions as { deny: string[] }).deny).toContain('Bash(rm:*)')
  })

  test('a value the guards file already holds is not replaced', () => {
    const h = home()
    mkdirSync(join(h, 'guards'), { recursive: true })
    writeFileSync(guardsFile(h), JSON.stringify({ tui: 'fullscreen' }))
    expect(settingsOf(mainLaunchArgs(['--x'], h, ioIn(h)).args).tui).toBe('fullscreen')
  })

  test("the owner's own --settings is left exactly where and what it is", () => {
    const h = home()
    const r = mainLaunchArgs(['--x', '--settings', '/home/alex/mine.json'], h, ioIn(h))
    expect(r.args).toContain('/home/alex/mine.json')
    expect(r.args.join(' ')).not.toContain('tui')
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

  test("a key the owner's own settings already set is left out, the rest stay (no guards)", () => {
    const h = home()
    mkdirSync(join(h, 'claude-dir'), { recursive: true })
    writeFileSync(
      join(h, 'claude-dir', 'settings.json'),
      JSON.stringify({ tui: 'fullscreen', spinnerTipsEnabled: true }),
    )
    const s = settingsOf(mainLaunchArgs(['--x'], h, ioIn(h)).args)
    expect('tui' in s).toBe(false)
    expect('spinnerTipsEnabled' in s).toBe(false)
    expect(s.feedbackSurveyRate).toBe(0)
    expect(s.awaySummaryEnabled).toBe(false)
  })

  test("the same with the guards installed: the owner's tui is not in the launch file", () => {
    const h = home()
    mkdirSync(join(h, 'guards'), { recursive: true })
    mkdirSync(join(h, 'claude-dir'), { recursive: true })
    writeFileSync(guardsFile(h), JSON.stringify({ permissions: { deny: [] } }))
    writeFileSync(join(h, 'claude-dir', 'settings.json'), JSON.stringify({ tui: 'fullscreen' }))
    const s = settingsOf(mainLaunchArgs(['--x'], h, ioIn(h)).args)
    expect('tui' in s).toBe(false)
    expect(s.feedbackSurveyRate).toBe(0)
  })

  test('a missing or unparseable owner file sets none', () => {
    expect(ownerQuietKeys(() => null, '/home/alex/.claude').size).toBe(0)
    expect(ownerQuietKeys(() => '{not json', '/home/alex/.claude').size).toBe(0)
    expect([...ownerQuietKeys(() => '{"tui":"default","other":1}', '/home/alex/.claude')]).toEqual(['tui'])
  })
})
