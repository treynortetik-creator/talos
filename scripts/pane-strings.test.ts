// Guard: no owner-facing text tells the owner to open Terminals, run `tmux attach`, ssh somewhere or run `claude /login`
// (scripts/pane-strings.ts has the rule and its reasons). The allowlist below is the whole list of exceptions: developer text, screen text that is only
// matched and never shown, and strings not yet converted, each naming the row of the pane-prompts plan that removes it (round 2 converted
// rows 5 and 6, the sign-in ones; round 3 rows 2, 3 and 4: the MCP server approval, the development-channels question and the bypass
// disclaimer; round 4 rows 8 and 9 on the Mac: the tool permission and the agent's own question). An entry that matches nothing fails the test, so a converted string must leave the list.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type Allowed, judge, scan } from './pane-strings.ts'
import { ROOT } from './size-report.ts'

const SCREEN = 'screen text Claude Code draws, matched and never shown to the owner'
const SWIFT_NOTICE = 'apps/desktop/Sources/TalosDesktopCore/SupervisorNotice.swift'
const SESSION_SWITCHER = 'apps/desktop/Sources/TalosDesktopCore/SessionSwitcher.swift'
const WORKER_NOTICES = 'apps/bridge/src/worker-lifecycle/worker-notices.ts'
const LINUX_USAGE_LIMIT = 'apps/bridge/src/supervisor/usage-limit.ts'

const SIGN_IN_WAYS = 'apps/bridge/src/sdk-thread/checks.ts'

const ALLOWED: Allowed[] = [
  // the owner asked for this one: the [Open terminal] button on the quiet notice opens the agent's terminal in the Mac app
  {
    file: 'apps/web/src/features/threads/messageActionWords.ts',
    line: "open_terminal: 'Open terminal'",
    why: 'owner 11/26 06:47 asked for an Open terminal button',
    row: 'owner asked for it',
  },
  // the phone's terminal-on-demand (#188) names the same owner-asked [Open terminal] button, not a real terminal
  {
    file: 'apps/web/src/features/terminal/remote/words.ts',
    line: 'tap Open terminal again in a moment',
    why: 'names the in-app Open terminal button the owner asked for (11/26 06:47)',
    row: 'owner asked for it',
  },
  // the Mac's Advanced menu names the same in-app [Open terminal] button (terminal on demand for an SDK thread), not a real terminal
  {
    file: 'apps/desktop/Sources/TalosDesktopCore/SdkMenu.swift',
    line: 'public static let openTerminalTitle = "Open terminal"',
    why: 'names the in-app Open terminal button the owner asked for (11/26 06:47)',
    row: 'owner asked for it',
  },
  // screen text that is only matched
  {
    file: 'apps/desktop/Sources/TalosDesktopCore/DialogMatcher.swift',
    line: 'public static let login = [',
    why: SCREEN,
    row: 'detect',
  },
  { file: 'apps/desktop/Sources/TalosDesktopCore/BoxFrame.swift', line: '"Run /login"', why: SCREEN, row: 'detect' },
  {
    file: 'apps/desktop/Sources/TalosDesktopCore/FirstStartScreens.swift',
    line: 'Run /login".lowercased(',
    why: SCREEN,
    row: 'detect',
  },
  { file: 'apps/bridge/src/supervisor/screen.ts', line: "login: ['Please run /login'", why: SCREEN, row: 'detect' },
  { file: 'apps/bridge/src/supervisor/box-frame.ts', line: "'Run /login',", why: SCREEN, row: 'detect' },
  // developer text: the owner-typed talos-app command gate (on purpose) and the developer's attach command
  {
    file: 'apps/bridge/src/cli-main.ts',
    line: 'only runs in Terminal, typed by you',
    why: 'the gate is the point: this command must be typed by the owner, never an agent',
    row: 'advanced',
  },
  {
    file: 'apps/desktop/Sources/TalosDesktopCore/MacWords.swift',
    line: 'public static let copyAttachCommand = "Copy tmux attach command"',
    why: 'a developer menu item, now only in the Advanced submenu and the Advanced tab',
    row: 'advanced',
  },
  // not a pane prompt: installing tmux with Homebrew
  {
    file: 'apps/desktop/Sources/TalosDesktopCore/OnboardingText.swift',
    line: 'Open Terminal and run: brew install tmux',
    why: 'the Homebrew install of tmux is not a Claude Code prompt',
    row: 'out of scope (prerequisite install)',
  },
  // developer commands the owner types in the Mac's Terminal app (talos-app enroll, install-guards, doctor), the Run in Terminal button, and the
  // Advanced menu: no Claude Code prompt is answered there
  {
    file: 'apps/desktop/Sources/TalosDesktop/SignIn.swift',
    line: 'Or run it yourself in Terminal:',
    why: 'a developer command typed in the Mac Terminal app, not a Claude Code prompt',
    row: 'cli',
  },
  {
    file: 'apps/desktop/Sources/TalosDesktopCore/AgentFolderSetup.swift',
    line: 'or run ./install.sh in Terminal.',
    why: 'a developer command typed in the Mac Terminal app, not a Claude Code prompt',
    row: 'cli',
  },
  {
    file: 'apps/desktop/Sources/TalosDesktopCore/AgentFolderSetup.swift',
    line: 'Rebuild it from your own clone: in Terminal, ',
    why: 'a developer command typed in the Mac Terminal app, not a Claude Code prompt',
    row: 'cli',
  },
  {
    file: 'apps/desktop/Sources/TalosDesktopCore/MacWords.swift',
    line: 'public static let forbidden = ["relay"',
    why: 'the list of words the words guard forbids, matched and never shown',
    row: 'detect',
  },
  {
    file: 'apps/desktop/Sources/TalosDesktopCore/MainRestartCheck.swift',
    line: "press Esc in Main's pane; Esc is the only key to press there",
    why: 'the restart-stall line for a dialog Talos does not name',
    row: '11, 12',
  },
  {
    file: 'apps/desktop/Sources/TalosDesktopCore/SessionSwitcher.swift',
    line: "press Esc in this thread's pane in Terminals; Esc is the only key to press there",
    why: 'the computer-use permissions line',
    row: '10',
  },
  {
    file: 'apps/desktop/Sources/TalosDesktopCore/SignInHelp.swift',
    line: 'Run it in Terminal. It prints a one-time link',
    why: 'a developer command typed in the Mac Terminal app, not a Claude Code prompt',
    row: 'cli',
  },
  {
    file: 'apps/desktop/Sources/TalosDesktopCore/SignInHelp.swift',
    line: 'type y in Terminal if they match',
    why: 'a developer command typed in the Mac Terminal app, not a Claude Code prompt',
    row: 'cli',
  },
  {
    file: 'apps/bridge/src/card-cli.ts',
    line: 'Run it in Terminal.',
    why: 'a developer command typed in the Mac Terminal app, not a Claude Code prompt',
    row: 'cli',
  },
  {
    file: 'apps/bridge/src/doctor-mods.ts',
    line: 'Run `claude plugin list` in Terminal',
    why: 'a developer command typed in the Mac Terminal app, not a Claude Code prompt',
    row: 'cli',
  },
  {
    file: 'apps/bridge/src/doctor-mods.ts',
    line: 'run `claude doctor` in Terminal',
    why: 'a developer command typed in the Mac Terminal app, not a Claude Code prompt',
    row: 'cli',
  },
  {
    file: 'apps/bridge/src/guards/refresh.ts',
    line: 'run talos-app install-guards in Terminal.',
    why: 'a developer command typed in the Mac Terminal app, not a Claude Code prompt',
    row: 'cli',
  },
  {
    file: 'apps/bridge/src/guards/refresh.ts',
    line: 'Run talos-app install-guards again in Terminal.',
    why: 'a developer command typed in the Mac Terminal app, not a Claude Code prompt',
    row: 'cli',
  },
  {
    file: 'apps/bridge/src/guards/refresh.ts',
    line: 'run talos-app install-guards from it in Terminal.',
    why: 'a developer command typed in the Mac Terminal app, not a Claude Code prompt',
    row: 'cli',
  },
  {
    file: 'apps/bridge/src/guards/rules.ts',
    line: 'Only the owner runs those, in Terminal.',
    why: 'a developer command typed in the Mac Terminal app, not a Claude Code prompt',
    row: 'cli',
  },
  {
    file: 'apps/bridge/src/guards/rules.ts',
    line: 'Ask the owner to run it in Terminal.',
    why: 'a developer command typed in the Mac Terminal app, not a Claude Code prompt',
    row: 'cli',
  },
  {
    file: 'apps/bridge/src/tripwire.ts',
    line: 'run talos-app devices in Terminal',
    why: 'a developer command typed in the Mac Terminal app, not a Claude Code prompt',
    row: 'cli',
  },
  {
    file: 'apps/bridge/src/pane-run.ts',
    line: 'cannot run a script in the pane',
    why: 'the Run in Terminal feature (a script the owner chose to run), not a prompt',
    row: 'advanced',
  },
  {
    file: 'apps/web/src/features/help/content.ts',
    line: 'and answer the dialog in the pane yourself.',
    why: 'Help for the Advanced menu item Show my agent’s screen',
    row: 'advanced',
  },
  {
    file: 'apps/web/src/features/threads/RunButton.tsx',
    line: 'Run in Terminal needs it.',
    why: 'the Run in Terminal button is a product feature, not a prompt',
    row: 'advanced',
  },
  {
    file: 'apps/web/src/features/threads/RunButton.tsx',
    line: "'Ran in Terminal'",
    why: 'the Run in Terminal button',
    row: 'advanced',
  },
  {
    file: 'apps/web/src/features/threads/RunButton.tsx',
    line: "Didn't run in Terminal",
    why: 'the Run in Terminal button',
    row: 'advanced',
  },
  {
    file: 'apps/web/src/features/threads/RunButton.tsx',
    line: 'No answer from Terminal; see the thread.',
    why: 'the Run in Terminal button',
    row: 'advanced',
  },
  {
    file: 'apps/web/src/features/threads/RunButton.tsx',
    line: "'Run in Terminal'",
    why: 'the Run in Terminal button',
    row: 'advanced',
  },
  { file: SWIFT_NOTICE, line: 'press Esc there to close it', why: 'the computer-use line for Main', row: '10' },
  // the two states where the Mac app has no sign-in of its own to offer, so the command is the only way on
  {
    file: SIGN_IN_WAYS,
    line: '`${LOGIN} in Terminal on your Mac`',
    why: "said only where the app's Sign in to Claude… would do nothing",
    row: 'no way in the app yet',
  },
  {
    file: SIGN_IN_WAYS,
    line: 'or sign in with an account that has it: ${LOGIN} in Terminal.',
    why: 'signed in with an account without the plan: the app starts no new sign-in then',
    row: 'no way in the app yet',
  },
  // rows not converted yet
  {
    file: LINUX_USAGE_LIMIT,
    line: 'To go on now, press Esc in ${pane}',
    why: "the Linux supervisor's usage-limit line: the card is Mac-only so far (FOLLOWUPS)",
    row: '7 on Linux',
  },
  {
    file: LINUX_USAGE_LIMIT,
    line: 'Another model will not help with this one: press Esc in ${pane}',
    why: "the Linux supervisor's usage-limit line: the card is Mac-only so far (FOLLOWUPS)",
    row: '7 on Linux',
  },
  {
    file: LINUX_USAGE_LIMIT,
    line: 'Press Esc in ${pane} to close the menu; more needs your admin.',
    why: "the Linux supervisor's usage-limit line: the card is Mac-only so far (FOLLOWUPS)",
    row: '7 on Linux',
  },
  {
    file: LINUX_USAGE_LIMIT,
    line: 'Press Esc in ${pane} to close the menu; changing the spend limit',
    why: "the Linux supervisor's usage-limit line: the card is Mac-only so far (FOLLOWUPS)",
    row: '7 on Linux',
  },
  {
    file: LINUX_USAGE_LIMIT,
    line: 'Press Esc in ${pane} to close the menu; going on needs a plan.',
    why: "the Linux supervisor's usage-limit line: the card is Mac-only so far (FOLLOWUPS)",
    row: '7 on Linux',
  },
  {
    file: LINUX_USAGE_LIMIT,
    line: 'Press Esc in ${pane} to close the menu; if the limit is one model',
    why: "the Linux supervisor's usage-limit line: the card is Mac-only so far (FOLLOWUPS)",
    row: '7 on Linux',
  },
  {
    file: SESSION_SWITCHER,
    line: 'open this thread in Terminals on the Mac to answer',
    why: 'the default dialog line',
    row: '1, 11',
  },
  {
    file: WORKER_NOTICES,
    line: 'attach on ${w.machine}',
    why: 'Linux thread lines name the tmux session (the Mac side of rows 8 and 9 is converted; Linux is not)',
    row: '1, 8 and 9 on Linux, 11, 12',
  },
  {
    file: WORKER_NOTICES,
    line: 'Attach on ${w.machine}',
    why: 'Linux thread lines name the tmux session',
    row: '8 and 9 on Linux, 11, 12',
  },
]

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('no owner-facing text sends the owner to a terminal', () => {
  const hits = scan(ROOT)
  const { uncovered, stale } = judge(hits, ALLOWED)

  it('every instruction in the tree is on the allowlist, with a row', () => {
    expect(uncovered.map((h) => `${h.file}:${h.line} [${h.id}] ${h.text.slice(0, 120)}`)).toEqual([])
    for (const a of ALLOWED) expect(a.row.length).toBeGreaterThan(0)
  })

  it('every allowlist entry still matches a line (a converted string leaves the list)', () => {
    expect(stale.map((a) => `${a.file}: ${a.line}`)).toEqual([])
  })

  it('a planted string fails the scan, in each of the three trees', () => {
    const root = mkdtempSync(join(tmpdir(), 'talos-pane-strings-'))
    dirs.push(root)
    const plant = (rel: string, body: string) => {
      mkdirSync(join(root, rel, '..'), { recursive: true })
      writeFileSync(join(root, rel), body)
    }
    plant('apps/desktop/Sources/X/A.swift', 'let t = "Open Terminals… to answer it"\n')
    plant('apps/bridge/src/b.ts', 'export const t = `ssh to ${machine} and run claude /login`\n')
    plant('apps/web/src/c.tsx', 'export const t = <p>Run tmux attach -t talos</p>\n')
    const found = scan(root)
    const bad = judge(found, ALLOWED).uncovered
    expect([...new Set(bad.map((h) => h.file))].sort()).toEqual([
      'apps/bridge/src/b.ts',
      'apps/desktop/Sources/X/A.swift',
      'apps/web/src/c.tsx',
    ])
    // control: a clean tree and a comment-only mention pass
    const clean = mkdtempSync(join(tmpdir(), 'talos-pane-strings-'))
    dirs.push(clean)
    mkdirSync(join(clean, 'apps/bridge/src'), { recursive: true })
    writeFileSync(
      join(clean, 'apps/bridge/src/ok.ts'),
      '// never say "tmux attach" to the owner\nexport const t = "Sign in to Claude again"\n',
    )
    expect(scan(clean)).toEqual([])
  })
})
