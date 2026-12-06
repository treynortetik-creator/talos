// The pane host on a Mac that has no tmux. Main's pane there is the app's, and a Mac's thread panes are the app's too, so nothing in
// this process starts a pane: every call that would is refused with one line, and every read says "nothing to read".
import type {
  DialogKeyKind,
  PtyDialogKey,
  PtyExit,
  PtyHost,
  PtyHostKind,
  PtyLaunch,
  PtySendResult,
  WorkerHost,
} from '@talos-app/protocol'

export const NO_PANE_LINE = 'Main’s pane is run by the app on a Mac'

export class NoPaneHost implements PtyHost, WorkerHost {
  readonly kind: PtyHostKind = 'direct'
  start(_launch: PtyLaunch): Promise<number> {
    return Promise.reject(new Error(NO_PANE_LINE))
  }
  restart(_launch: PtyLaunch): Promise<number> {
    return Promise.reject(new Error(NO_PANE_LINE))
  }
  setMarker(): Promise<void> {
    return Promise.reject(new Error(NO_PANE_LINE))
  }
  attachIfRunning(_session: string): Promise<number | null> {
    return Promise.resolve(null)
  }
  probe(): Promise<{ kind: 'unknown' }> {
    return Promise.resolve({ kind: 'unknown' })
  }
  send(_keys: Uint8Array): Promise<PtySendResult> {
    return Promise.resolve('refused')
  }
  sendDialogKey(_key: PtyDialogKey, _kind?: DialogKeyKind): Promise<PtySendResult> {
    return Promise.resolve('refused')
  }
  sendLine(_text: string): Promise<PtySendResult> {
    return Promise.resolve('refused')
  }
  sendText(_text: string): Promise<PtySendResult> {
    return Promise.resolve('refused')
  }
  sendEnterKey(): Promise<PtySendResult> {
    return Promise.resolve('refused')
  }
  sendBackspaces(_n: number): Promise<PtySendResult> {
    return Promise.resolve('refused')
  }
  lastKeyRefusal() {
    return { why: NO_PANE_LINE }
  }
  visibleRows(_opts?: { scrollback?: number }): Promise<string[] | null> {
    return Promise.resolve(null)
  }
  visibleRowsEscaped(): Promise<string[] | null> {
    return Promise.resolve(null)
  }
  lastOutputAt(): Promise<number | null> {
    return Promise.resolve(null)
  }
  /** Null: the clients cannot be read, which every typing guard treats as someone typing. */
  clientActivities(): Promise<number[] | null> {
    return Promise.resolve(null)
  }
  inCopyMode(): Promise<boolean | null> {
    return Promise.resolve(null)
  }
  marker(): Promise<string | null> {
    return Promise.resolve(null)
  }
  terminate(_graceMs: number): Promise<void> {
    return Promise.resolve()
  }
  close(): Promise<void> {
    return Promise.resolve()
  }
  signal(_sig: NodeJS.Signals): boolean {
    return false
  }
  detach(): void {}
  childPid(): number | null {
    return null
  }
  onExit(_cb: (exit: PtyExit) => void): void {}
}
