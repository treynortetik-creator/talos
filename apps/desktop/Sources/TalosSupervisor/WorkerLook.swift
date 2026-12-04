import Foundation
import TalosDesktopCore

/// The repair look: a thread's real session runs in its pane, but the record says nothing runs there (`parked` or `failed`, no pane
/// pid). The hub accepts a session's hello only against a recorded pane pid, so until the record is true that session can say hello for
/// ever and never be typed into. The look reads the pane, checks it is THIS thread's own launch, and writes it down. It starts nothing
/// and stops nothing, and it never tells the hub anything: the session's next hello passes the proof as it is.
///
/// Where it runs, and nowhere else: after adoption for each entry the file held as parked or failed, at the start of a wake for the
/// thread (pointer, resume, restart, fresh), in `start` before the session name is read (so `stopStrayWorker` is never reached for a
/// pane the look can take), and on the hub's nudge (`workers/<id>/look`, taken like a wake, its content never read).
extension WorkerManager {
  enum LookWhy: String { case adopt, wake, start, nudge }

  /// After the first adoption: one look per parked or failed entry the file held, as soon as the settings are known.
  func lookAfterAdopt(_ settings: DedicatedSettings?, now t: Double) {
    guard let settings, !lookAtStart.isEmpty else { return }
    let ids = lookAtStart.sorted()
    lookAtStart = []
    for id in ids { lookAtPane(id, settings, why: .adopt, now: t) }
  }

  /// The hub's nudge for this thread: the `look` file is renamed aside and deleted, its content never read. True when there was one.
  func takeLookFile(_ id: String) -> Bool {
    let file = dir(id) + "/look"
    guard rename(file, file + ".taken") == 0 else { return false }
    unlink(file + ".taken")
    return true
  }

  /// True when the entry was made true: live, with the pane's real pid. Everything else leaves everything as it was.
  @discardableResult
  func lookAtPane(_ id: String, _ settings: DedicatedSettings, why: LookWhy, now t: Double) -> Bool {
    guard let r = rt[id], r.entry.state == "parked" || r.entry.state == "failed", !r.adoptPending, !fileRefused,
      unreadableKept[id] == nil, let s = settings.threads[id]
    else { return false }
    // an owner's stop stays a stop (the stop is on the entry, in memory as in the file)
    if r.entry.stopped_why == "owner" { return false }
    let was = r.entry.state
    // by the session's own name, never a pane id this copy may have kept from an older tmux server
    let named = tmux(id).withPane(nil)
    guard run(named.hasSession()).ok else { return false }
    let read = run(named.paneState())
    // a dead pane, a gone session or an answer that cannot be read: nothing to repair, or no fact (a start then goes as it does today)
    guard read.ok, let ps = TmuxCommands.parsePaneState(read.out), !ps.dead, let pid = ps.pid, let snap = probe.snapshot(pid) else { return false }
    func refuse(_ because: String) -> Bool {
      audit("worker_pane_repair_refused thread=\(id) why=\(because) look=\(why.rawValue)")
      return false
    }
    // The launch nonce is the proof, never the command line alone: any process of this user can read another's argv.
    guard let nonce = launchNonce(id), !nonce.isEmpty else { return refuse("no nonce is recorded for this thread’s last launch") }
    guard namesThread(id, snap) else {
      return refuse("the pane's command line is not this thread's worker")
    }
    if let sid = Self.sessionId(argv: snap.argv), let known = r.entry.session_id, sid != known { return refuse("the session id differs") }
    guard snap.pgid == pid else { return refuse("the pane is not this thread’s launch") }
    switch nonceCheck(pid, snap, nonce) {
    case .holds: break
    case .differs: return refuse("the pane is not this thread’s launch")
    case .unreadable: return refuse("the pane's environment cannot be read")
    }
    let cwd = s.cwd ?? options.agentDir
    if cwd != options.agentDir, let other = folderHolder(cwd, by: id, s, settings) {
      return refuse("the session of \(other) works in this folder")
    }
    claimRunningPane(id, ps: ps, snap: snap, pid: pid, named: false, now: t)
    guard var n = rt[id] else { return false }
    // a session found like this is the owner's live one, possibly mid-turn: active as of now, never idle from the entry's old clocks
    n.entry.state = "live"
    n.entry.error = nil
    n.entry.parked_at = nil
    n.entry.clearStatusFields()  // stopped_why, needs_you and the turn the entry had: none of them describes this session
    n.startedAt = t
    n.startedAwake = awake()
    n.readyAt = t
    n.lastActive = t
    n.activeAwake = n.startedAwake
    n.cut.rerunSeenBusy = false
    n.heldSince = nil  // a start that waited on the cap: the session is already running
    n.heldUnreadable = false
    rt[id] = n
    dirty = true
    writeFile()  // at once: the hub matches the hello against the recorded pane pid
    audit("worker_pane_repaired thread=\(id) pid=\(pid) from=\(was) look=\(why.rawValue)")
    return true
  }

  /// The start's line for the timeline, once the pane is claimed (its pid is known): the state before and after.
  func noteStart(_ id: String, from: String, resume: Bool) {
    let r = rt[id]
    audit("worker_start thread=\(id) pid=\(r?.entry.pane_pid ?? 0) session=\(r?.entry.session_id ?? "") resume=\(resume ? "yes" : "no") from=\(from) to=\(r?.entry.state ?? "")")
  }

  enum NonceCheck { case holds, differs, unreadable }

  /// Whether a process of the pane's group holds exactly this value in `TALOS_APP_WORKER_NONCE`: the leader, whose environment is what a
  /// launch gives its pane; only when the kernel shows nothing of the leader's environment, the other processes of that one group (through
  /// the probe). A group that shows no environment at all is `unreadable`, not a different launch.
  private func nonceCheck(_ pid: Int32, _ snap: ProcessSnapshot, _ nonce: String) -> NonceCheck {
    func read(_ env: [String: String]) -> NonceCheck? {
      env.isEmpty ? nil : (env["TALOS_APP_WORKER_NONCE"] == nonce ? .holds : .differs)
    }
    if let c = read(snap.env) { return c }
    var seen = NonceCheck.unreadable
    for m in probe.groupSnapshots(pid) ?? [] {
      guard let c = read(m.env) else { continue }
      if c == .holds { return .holds }
      seen = .differs
    }
    return seen
  }
}
