import Foundation
import TalosDesktopCore

extension AutoUpdater {
  /// #1806: the launchd helper (the hub, and SDK Main's host) keeps the code it started with, and a kit put in place without an update
  /// run (a hand install) never restarts it. Once per launch, after the catch-up has had its say, the helper's own record is compared with
  /// the kit's head; a helper on other code is restarted when two quiet looks in a row also see no SDK turn. Only `launchctl kickstart`
  /// of the helper: never Main's tmux, Theia or a thread's session.
  func checkStaleHelper() {
    guard var wait = staleHelper, catchupTried, catchup == nil, catchupOffer == nil, catchupBackoff == nil,
      let co = hooks.checkout(), let head = codeHead(co)
    else { return }
    if hooks.helperRunsCommit(head) { staleHelper = nil; return }  // answered: no quiet moment is needed to know it
    switch wait.look(quiet: hooks.look().isEmpty && !hooks.helperBusy(), now: hooks.awake()) {
    case .wait: staleHelper = wait
    case .gaveUp: staleHelper = QuietWait()
    case .go:
      staleHelper = nil
      guard let r = hooks.restartStaleHelper(head) else { return }
      audit("helper_restarted", ["why": "stale", "from": String(r.from.prefix(12)), "to": String(head.prefix(12)), "answer": "\(r.answer)"])
      if r.answer == .refused { hooks.post(AutoUpdate.staleHelperLine) }
    }
  }

  /// Right before every kickstart of the background helper, whoever asked: the time of an update's own restart is read from this row. Any thread.
  public func noteHelperKick() { audit("helper_kick") }

  /// #1806 (b): the check at the start of a switch to the SDK (`Supervisor.Options.prepareSdkSwitch`). A helper on older code than the kit is
  /// restarted (a fresh attempt every time: a refusal for this head earlier is not remembered), unless SDK work is in a turn. Blocking (git and
  /// launchctl): call it off the main thread. No kit, or a helper that runs the kit's head: ready, and nothing is logged.
  public func prepareSdkSwitch() -> SdkSwitchPrep {
    guard let co = hooks.checkout(), let head = codeHead(co) else { return .ready }
    switch hooks.kickHelperForSwitch(head) {
    case .current: return .ready
    case .busy: return .busy
    case .kicked(let from, let answer):
      let fields = ["why": "sdk_switch", "from": String(from.prefix(12)), "to": String(head.prefix(12)), "answer": "\(answer)"]
      if answer == .refused {
        audit("helper_restart_refused", fields)
        return .refused
      }
      audit("helper_restarted", fields)
      return .ready
    }
  }
}

/// `<talos home>/run/talos-helper-record.json`, written by the helper itself at start (`apps/bridge/src/supervisor/helper-record.ts`): its pid and commit.
public enum HelperRecord {
  public static let file = "run/talos-helper-record.json"

  /// The record's bytes, but only of a plain file: a link in its place (an agent's plant) reads as no record, which is stale.
  public static func read(home: String) -> Data? {
    let path = home + "/" + file
    var st = stat()
    guard lstat(path, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else { return nil }
    return FileManager.default.contents(atPath: path)
  }

  public static func parse(_ data: Data?) -> (pid: Int32, commit: String)? {
    guard let data, let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let pid = (o["pid"] as? NSNumber)?.intValue, pid > 0,
      pid < Int(Int32.max), let c = o["commit"] as? String, c.count >= 7
    else { return nil }
    return (Int32(pid), c.lowercased())
  }

  /// SDK Main or an SDK thread is in a turn (or changing state), or the files cannot be read: not a moment to kill the helper.
  public static func sdkBusy(home: String) -> Bool {
    let live = FileManager.default.contents(atPath: home + "/" + MainSdkLive.file)
    // a helper that died in the middle of a turn leaves `busy` behind: only a running one counts
    if MainSdkLive.busy(live), MainSdkLive.running(live, nowMs: Date().timeIntervalSince1970 * 1000) { return true }
    switch SdkWorkers.read(talosHome: home) {
    case .absent: return false
    case .torn: return true
    case .ok(let threads): return threads.values.contains { ["starting", "busy", "parking", "stopping"].contains($0.state) }
    }
  }
}

extension SdkHelperRestarter {
  /// #1871: the running helper is the process its own record names, and that record's commit is `head` (so a restart would change nothing).
  public func runsCommit(head: String, record: Data?) -> Bool {
    // the record first: a helper on other code is told without starting launchctl
    guard let rec = HelperRecord.parse(record), head.lowercased().hasPrefix(rec.commit) || rec.commit.hasPrefix(head.lowercased()),
      case .running(let pid) = SuperviseAgentRunner.state(uid: uid, via: run)
    else { return false }
    return rec.pid == Int32(pid)
  }

  /// The running helper has no record, a record of another process, or one of other code than `head`: kickstart it (once per commit).
  /// nil when it runs `head`, or is not running (nothing old to replace).
  public func restartIfStale(head: String, record: Data?) -> (from: String, answer: AutoUpdate.MainRestart)? {
    guard case .running(let pid) = SuperviseAgentRunner.state(uid: uid, via: run) else { return nil }
    let rec = HelperRecord.parse(record)
    if let rec, rec.pid == Int32(pid), head.lowercased().hasPrefix(rec.commit) || rec.commit.hasPrefix(head.lowercased()) { return nil }
    return (from: rec?.commit ?? "unknown", answer: restart(for: head))
  }

  /// What the switch's check did (#1806).
  public enum SwitchKick: Equatable, Sendable {
    case current
    case busy
    case kicked(from: String, answer: AutoUpdate.MainRestart)
  }

  /// A running helper that is not on `head` (`restartIfStale`'s test) is kickstarted, now and for real: never the answer cached for this
  /// commit, and never while `busy` (an SDK turn would be cut and not rerun). `.current` when it runs `head` or does not run at all.
  public func restartForSwitch(head: String, record: Data?, busy: Bool) -> SwitchKick {
    guard case .running(let pid) = SuperviseAgentRunner.state(uid: uid, via: run) else { return .current }
    let rec = HelperRecord.parse(record)
    if let rec, rec.pid == Int32(pid), head.lowercased().hasPrefix(rec.commit) || rec.commit.hasPrefix(head.lowercased()) { return .current }
    if busy { return .busy }
    var answer = restart(for: head, fresh: true)
    // the same process still there is the old code, whatever launchctl answered
    if answer == .started, SuperviseAgentRunner.state(uid: uid, via: run) == .running(pid: pid) { answer = .refused }
    return .kicked(from: rec?.commit ?? "unknown", answer: answer)
  }
}
