// Zero Terminal for a Mac owner: no owner-facing web text tells a Mac to open Terminal or to run a talos-app command. A Mac
// has the Talos app's own menu; where it has no matching action yet the text says "open Talos on your Mac". Linux has no app,
// so its text may name a command, plainly. The one place a Mac may still see a command is the key problems, marked as an
// Advanced step for whoever runs the server, until the app can do it. The Mac app's own Terminal screen and the thread panes are features, not the
// macOS Terminal app, and stay.
// gate-reads: apps/web/src/*.ts apps/web/src/*.tsx
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { macMessage } from '../../src/features/health/rows.ts'
import {
  hostSteps,
  hostWords,
  LINUX_PAIR,
  MAC_APP_CONNECT,
  MAC_PHONE_LINK,
  PAIR_WAYS,
  PHONE_LINK_STEP,
  startStep,
} from '../../src/lib/hostWords.ts'

const SRC = join(import.meta.dirname, '..', '..', 'src')
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(n) ? [p] : []
  })

const COMMAND = /talos-app [a-z]|\.\/install\.sh|git pull/
const TERMINAL = /\bterminal\b/i
// a prompt only a person at a terminal can answer
const PROMPT = /answer y\b|type y\b|at the prompt/i

// Files that are Linux-only by name: the scheduler commands. hostWords.ts holds every host's words side by side, so it is
// checked by rendering them below, not line by line.
const LINUX_FILES =
  /^(lib\/hostWords\.ts|features\/schedules\/linuxCommands\.ts|features\/integrations\/slackReplyCommand\.ts)$/
// Files whose "Terminal" is the Talos app's own Terminal screen or pane (a feature, not the macOS Terminal app).
const OWN_TERMINAL =
  /^(features\/(terminal|panes)\/|features\/composer\/terminalQuote|features\/threads\/(RunButton|Nav|UtilityMenu|SystemRowActions|ThreadSettings|messageActionWords|quietLinesWords)|features\/phone\/PhoneChrome|features\/native\/attach|features\/browser\/|features\/help\/HelpBlocks|features\/problems\/routes|features\/settings\/SettingsScreen|ui\/|lib\/fake)/
// The few lines elsewhere (Shell, App, Help) that are the app's own Terminal screen, line by line.
const OWN_LINE =
  /Terminal screen|Talos Terminal|export type Place =|terminal: 'Terminal'|is always allowed|Only talos-app and these|onTerminal|useMatch\('\/terminal'\)|TerminalScreen|path="terminal"/

/** The one place a command may stand for a Mac: marked as an Advanced step for whoever runs the server. */
const withoutAdvancedStep = (t: string) => t.replace(/An Advanced step for whoever runs your server:[^.]*\./g, '')

describe('no Terminal or talos-app command for a Mac', () => {
  it('the Mac and unknown-computer wording from hostWords has neither', () => {
    const texts: string[] = []
    for (const host of ['mac', null] as const) {
      const s = hostSteps(host)
      texts.push(
        s.keyFix,
        s.superseded,
        s.asleep('7 days'),
        s.modQuiet,
        s.loginProof,
        s.rotate,
        s.dialogHere,
        s.dialogExpired,
      )
      texts.push(startStep(host))
      const never = macMessage('never', { host })
      texts.push(never.cause, never.next)
      if (host === 'mac') texts.push(s.answerThere, s.lookThere)
    }
    const w = hostWords('mac')
    texts.push(
      w.restart,
      w.restore ?? '',
      w.offline,
      MAC_APP_CONNECT,
      MAC_PHONE_LINK,
      PHONE_LINK_STEP,
      PAIR_WAYS.split(';')[0] ?? '',
    )
    for (const kind of ['dropped', 'asleep', 'key_refused', 'superseded', 'mod_quiet', 'never'] as const) {
      const m = macMessage(kind, { host: 'mac' })
      texts.push(m.cause, m.next)
    }
    for (const raw of texts) {
      const t = withoutAdvancedStep(raw.replace(/on Linux, which has no app yet.*$/, '')) // the one clause that is Linux's, said as such
      expect(t, t).not.toMatch(COMMAND)
      expect(t, t).not.toMatch(PROMPT)
      // the app's own window is called Talos Terminal; the macOS Terminal app is never named
      expect(t.replace(/Talos Terminal/g, ''), t).not.toMatch(TERMINAL)
    }
    expect(LINUX_PAIR).toContain('talos-app enroll') // Linux keeps its one command, said plainly
    // the Advanced step is there for the key problems, marked, so whoever runs the server has a real path
    expect(hostSteps('mac').keyDetail).toContain('talos-app doctor --key-details')
    expect(hostSteps('mac').rotate).toContain('An Advanced step for whoever runs your server')
  })

  it('no other owner-facing source line sends a Mac to a command, a prompt or Terminal', () => {
    const offenders: string[] = []
    for (const f of walk(SRC)) {
      const rel = relative(SRC, f).split('\\').join('/')
      if (LINUX_FILES.test(rel) || OWN_TERMINAL.test(rel)) continue
      readFileSync(f, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          const t = line.trim()
          if (/^(\/\/|\*|\/\*|\{\/\*)/.test(t) || /@talos-app\//.test(t)) return
          if (!COMMAND.test(line) && !TERMINAL.test(line) && !PROMPT.test(line)) return
          if (OWN_LINE.test(line)) return
          offenders.push(`${rel}:${i + 1}: ${t.slice(0, 140)}`)
        })
    }
    expect(offenders).toEqual([])
  })
})
