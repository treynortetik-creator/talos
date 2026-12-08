import { MAIN_TMUX_SESSION, type PtyHost } from '@talos-app/protocol'
import { NoPaneHost } from './no-pane-host.ts'
import { systemIdentity } from './proc.ts'
import { TmuxPtyHost } from './tmux-host.ts'

/** Main's pane host: tmux where there is one; a Mac with none gets one that refuses every call (its panes are the app's). */
export function mainPaneHost(o: {
  tmux: string | null
  conf: string
  socket: string | undefined
  launchDir: string
  /** What the refusing host says when there is no tmux: absent on a Mac (its panes are the app's), NO_TMUX_LINE on Linux. */
  noTmuxLine?: string
}): PtyHost {
  if (!o.tmux) return new NoPaneHost(o.noTmuxLine)
  return new TmuxPtyHost({
    tmux: o.tmux,
    configPath: o.conf,
    session: MAIN_TMUX_SESSION,
    ...(o.socket ? { socket: o.socket } : {}),
    identity: systemIdentity,
    launchDir: o.launchDir,
  })
}
