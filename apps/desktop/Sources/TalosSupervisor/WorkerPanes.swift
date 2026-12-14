import Foundation
import TalosDesktopCore

/// Option C: how a worker's pane is read each tick (its state, who owns it, whether it is busy). Split out of `WorkerManager` to keep that
/// file under the size limit. What a tick has read is shared inside that tick (below), which `WorkerManager` used to ask again for every
/// decision.
///
/// What a tick has read is kept for the rest of that tick (`TickReads`), so nothing is asked of tmux twice: every launch of tmux costs CPU
/// and an antivirus scan. The reading is dropped when the tick ends and whenever anything is sent to tmux that is not a read (a key, a
/// start, a stop), so a decision never rests on a pane as it was before the app changed it.
struct TickReads {
  /// True only while a tick runs. A look made on the queue outside a tick (a sign-in restart, a popup answer) reads tmux itself and keeps
  /// nothing, and takes nothing a tick kept.
  var active = false
  /// A running worker's pane as `advance` read it this tick (its pid matched the group the worker owns), with the output time that came with
  /// the screen, once it has looked at the screen and judged busy from it: until then a footer-only repaint could not be told from output.
  var states: [String: TmuxCommands.PaneState] = [:]
  /// A worker's screen (plain `capture-pane`) as `advance` read it this tick (up to `screenRecheck` seconds old for a quiet pane).
  var screens: [String: String] = [:]
  /// Every pane on the socket as one `list-panes -a` said (or failed to say) this tick.
  var table: TmuxPaneTable.Read?
  /// Every client on the socket as one `list-clients` said (nil table: it failed) this tick.
  struct Clients { var table: TmuxCommands.ClientTable? }
  var clients: Clients?
  mutating func clear() {
    states = [:]
    screens = [:]
    table = nil
    clients = nil
  }
}

extension WorkerManager {
  /// A session is about to be stopped (a cap victim, an update restart), and that cuts whatever it is doing or has typed into it. The reads
  /// of the tick are seconds old by now (a turn can have begun, an owner can have attached and typed): dropped, and the decision is made
  /// again on one new `list-panes` and one new `list-clients`. Only where a session stands to be stopped.
  func dropTickReads() {
    tickReads.table = nil
    tickReads.states = [:]
    tickReads.clients = nil
  }

  /// Takes ownership of the pane `start` just made. A failed read leaves the worker `starting` with no group yet, and
  /// `advance` tries again: reporting "exited at once" on a failed read would leave it running, failed and unowned.
  func claimPane(_ id: String) -> Pane {
    switch lookupPane(id) {
    case .state(let ps):
      if ps.dead { return .gone(rows: lastRows(id)) }
      guard let pid = ps.pid, let snap = probe.snapshot(pid) else { return .unknown }
      signaller.own(pid, leaderStart: snap.startTime)
      rt[id]?.pgid = pid
      rt[id]?.entry.pane_pid = pid
      rt[id]?.paneId = ps.paneId ?? rt[id]?.paneId
      dirty = true
      return .running(ps)
    case .sessionAbsent:
      return .gone(rows: [])  // tmux says the session does not exist
    case .paneAbsent, .unreadable:
      return .unknown  // the session is there; what it shows can't be read: says nothing
    case .failed:
      let session = run(tmux(id).hasSession())
      return goneForSure(session, group: rt[id]?.pgid) ? .gone(rows: []) : .unknown
    }
  }

  /// What this tick's one `list-panes -a` says of a worker's pane (the pane the worker owns, else the session's). A launch that failed
  /// says nothing of any worker: `.failed`, and the caller asks `has-session` as it always did, never reads the pane another way.
  enum PaneLookup {
    case state(TmuxCommands.PaneState)
    case sessionAbsent
    case paneAbsent
    case unreadable
    case failed
  }

  /// The table of this tick, made at the first need. The first read of a tick is always a new one (nothing older is taken), then it is
  /// kept for the rest of the tick, until something is sent to tmux that is not a read (`run`).
  func paneTableRead() -> TmuxPaneTable.Read {
    if tickReads.active, let kept = tickReads.table { return kept }
    let cmds = TmuxCommands(tmux: options.tmux, socket: options.socket, configPath: options.tmuxConf)
    let read = TmuxPaneTable.shared(socket: options.socket).read(maxAge: 0) { run(cmds.listAllPanes()) }
    // kept for the tick when it worked, or when it hung (not asked again and again for as many sessions: each wait is `callTimeout`); a quick
    // refusal is asked again by the next reader, as the per-session reads it replaces were
    if tickReads.active, read.table != nil || read.result.timedOut { tickReads.table = read }
    return read
  }

  /// A worker's pane as the table says: by the pane id the worker owns, or (`byName`, or before it owns one) by its session's name.
  func lookupPane(_ id: String, byName: Bool = false) -> PaneLookup {
    let read = paneTableRead()
    guard let table = read.table else { return .failed }
    let name = WorkerSpec.tmuxName(id)
    switch table.lookup(session: name, paneId: byName ? nil : rt[id]?.paneId) {
    case .state(let ps): return .state(ps)
    case .sessionAbsent: return .sessionAbsent
    case .paneAbsent: return .paneAbsent
    case .unreadable: return .unreadable
    }
  }

  // MARK: per-tick progress

  enum Pane {
    case running(TmuxCommands.PaneState)
    /// tmux says it's gone (or it's no longer ours). `rows`: its last screen, when it can still be read.
    case gone(rows: [String])
    /// A failed read says nothing: never a reason to touch a worker.
    case unknown
  }

  func lastRows(_ id: String) -> [String] {
    let c = run(tmux(id).captureRecent(lines: 40))
    return c.ok ? TmuxCommands.parseCapture(c.out) : []
  }

  func pane(_ id: String, group: Int32) -> Pane {
    switch lookupPane(id) {
    case .state(let ps):
      if ps.dead { return .gone(rows: lastRows(id)) }
      // pane ids restart with a new tmux server: this id may name someone else's pane now
      guard ps.pid == group else { return .gone(rows: []) }
      return .running(ps)
    case .sessionAbsent:
      return .gone(rows: [])  // tmux says the session does not exist: what `has-session` answered
    case .paneAbsent, .unreadable:
      // the session is there, the pane can't be read: tmux can't say. The kernel can: a group with nothing left in it has gone.
      return signaller.leaderAlive(group) ? .unknown : .gone(rows: [])
    case .failed:
      let session = run(tmux(id).hasSession())
      if goneForSure(session, group: group) { return .gone(rows: []) }
      return signaller.leaderAlive(group) ? .unknown : .gone(rows: [])
    }
  }

  /// The idle park's last look: on the pane as it is now, not as `advance` read it at the start of the tick. An earlier read in the tick
  /// can hang for seconds, and a turn begun since by a message through the bridge sends nothing through tmux.
  func stillQuietForPark(_ id: String, now t: Double) -> Bool {
    dropTickReads()
    return !isBusy(id, now: t)
  }

  /// What a read of the pane's busy state came to: a pane that could not be read is told apart from one read as busy (#1484), because only
  /// a read busy pane can go stale in the launch catch-up.
  enum BusyRead { case quiet, busy, unreadable }

  /// Unknown counts as busy: only a pane read as quiet may be parked or chosen as the cap's victim.
  func isBusy(_ id: String, now t: Double) -> Bool { busyRead(id, now: t) != .quiet }

  func busyRead(_ id: String, now t: Double) -> BusyRead {
    guard let r = rt[id], r.pgid > 0 else { return .unreadable }
    // the reading `advance` made a moment ago in this tick is the answer: nothing has been sent to the pane since (a send drops it).
    // `advance` has also looked at the screen with it (noteScreen), so its output time is already the one held: no repaint to judge.
    if tickReads.active, let ps = tickReads.states[id], !ps.dead, ps.pid == r.pgid {
      return ps.activity == nil ? .unreadable : (readsBusy(id, ps, now: t) ? .busy : .quiet)
    }
    guard case .state(var ps) = lookupPane(id), !ps.dead, ps.pid == r.pgid, ps.activity != nil else { return .unreadable }
    // No screen look came with this read. An output time newer than the one held counts as activity only when the screen's body (the
    // idle clock's rule) has changed since the last look, or nothing but the screen is the same text (noise): a footer or status line
    // that alone changed is a repaint, and storing its time would renew the busy window on every beat of a waiting start.
    var repaint = false
    if let seen = ps.activity, let held = r.seenActivity, seen > held {
      // the screen and its output time in one call, as `advance` reads them: busy takes the time that belongs to the screen
      let look = run(tmux(id).captureWithActivity())
      guard look.ok, let capture = TmuxCommands.parseCaptureWithActivity(look.out) else { return .unreadable }
      ps.activity = capture.activity
      let rows = TmuxCommands.parseCapture(capture.text)
      repaint = r.body == WorkerActivity.body(rows: rows) && r.fullScreen != rows.joined(separator: "\n")
    }
    return readsBusy(id, ps, now: t, repaint: repaint) ? .busy : .quiet
  }

  /// Quiet by the wall clock alone isn't quiet: straight after a sleep or a clock change, a turn that was printing looks
  /// silent for hours. It must also have been silent for the busy window on the awake clock.
  func readsBusy(_ id: String, _ ps: TmuxCommands.PaneState, now t: Double, repaint: Bool = false) -> Bool {
    guard let seen = ps.activity else { return true }
    // output that only repainted the footer or status line is not a turn: busy keeps the output time it already held
    var a = outputForBusy(rt[id]?.seenActivity, seen, footerOut: rt[id]?.footerOut)
    if repaint, let held = rt[id]?.seenActivity { a = held }
    let w = awake()
    if rt[id]?.seenActivity != a { rt[id]?.activityChangedAwake = w }  // a first sighting counts: adopt seeds its own
    rt[id]?.seenActivity = a
    if t - a < options.busyWindow { return true }
    if let changed = rt[id]?.activityChangedAwake, w - changed < options.busyWindow { return true }
    return false
  }
}
