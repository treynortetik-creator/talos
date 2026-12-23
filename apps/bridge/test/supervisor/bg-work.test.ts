// Background work under a thread session's pane (bg-work.ts; the Mac's BackgroundWorkFoundTests). The table is a real session's,
// read with `ps -o pid,ppid,ucomm,command` on 2026-11-15 (Claude Code 2.1.325, native install), the home folder replaced.
// gate-reads: apps/desktop/Sources/TalosDesktopCore/BackgroundWorkFound.swift
import { describe, expect, it } from 'bun:test'
import { cutLine, found, isClaude, NO_BG, offenders, type Proc } from '../../src/supervisor/bg-work.ts'

const REAL: Proc[] = [
  { pid: 43682, ppid: 2326, name: '2.1.325', argv: ['/home/alex/.local/bin/claude', '--settings', '{}'] },
  { pid: 28796, ppid: 43682, name: 'caffeinate' },
  { pid: 43857, ppid: 43682, name: 'python3.12' },
  { pid: 43858, ppid: 43682, name: 'node', argv: ['/home/alex/.nvm/versions/node/v24.22.2/bin/node', 'mcp.js'] },
  {
    pid: 43859,
    ppid: 43682,
    name: 'bun',
    argv: ['/opt/homebrew/bin/bun', 'run', '--cwd', '/home/alex/talos/apps/bridge'],
  },
]
const WAITER = `source /home/alex/.claude/shell-snapshots/snapshot-zsh-1.sh 2>/dev/null || true && eval 'until grep -q "h20 exit=" /tmp/claude-501/tasks/bwd5h811r.output 2>/dev/null; do sleep 15; done' < /dev/null && pwd -P >| /tmp/claude-bdd8-cwd`
const BUSY: Proc[] = [
  ...REAL,
  { pid: 12726, ppid: 43682, name: 'zsh', argv: ['/bin/zsh', '-c', WAITER] },
  { pid: 66235, ppid: 12726, name: 'sleep' },
]

describe('background work under a session (bg-work.ts)', () => {
  it('the native install is claude: its servers and caffeinate are not work', () => {
    expect(isClaude(REAL[0] as Proc)).toBe(true)
    expect(found(REAL, 43682, () => null)).toEqual(NO_BG)
  })
  it('a background Bash command is work, counted once, its command shown (60 characters)', () => {
    const f = found(BUSY, 43682, () => null)
    expect(f.count).toBe(1)
    expect(f.first).toBe(
      'until grep -q "h20 exit=" /tmp/claude-501/tasks/bwd5h811r.output 2>/dev/null; do sleep 15; done'.slice(0, 60),
    )
    expect(cutLine(f)).toBe(`Parked while 1 background task(s) were running: ${f.first}.`)
    expect(offenders(BUSY, 999)).toEqual([]) // a pane that is gone gives none
  })
})
