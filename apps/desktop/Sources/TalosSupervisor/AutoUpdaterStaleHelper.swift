import Foundation
import TalosDesktopCore

extension AutoUpdater {
  /// #1806: the launchd helper (the hub, and SDK Main's host) keeps the code it started with, and a kit put in place without an update
  /// run (a hand install) never restarts it. Once per launch, after the catch-up has had its say, the helper's own record is compared with
  /// the kit's head; a helper on other code is restarted when two quiet looks in a row also see no SDK turn. Only `launchctl kickstart`
  /// of the helper: never Main's tmux, Theia or a thread's session.
  func checkStaleHelper() {
    guard var wait = staleHelper, catchupTried, catchup == nil, catchupOffer == nil, catchupBackoff == nil,
      let co = hooks.checkout(), let head = git(co, ["rev-parse", "HEAD"])?.lowercased()
    else { return }
    switch wait.look(quiet: hooks.look().isEmpty && !hooks.helperBusy(), now: hooks.awake()) {
    case .wait: staleHelper = wait
    case .gaveUp: staleHelper = QuietWait()
    case .go:
      staleHelper = nil
      guard let r = hooks.restartStaleHelper(head) else { return }
      audit("helper_restarted", ["why": "stale", "from": String(r.from.prefix(12)), "to": String(head.prefix(12)), "answer": "\(r.answer)"])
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
    if MainSdkLive.busy(FileManager.default.contents(atPath: home + "/" + MainSdkLive.file)) { return true }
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
    guard case .running(let pid) = SuperviseAgentRunner.state(uid: uid, via: run), let rec = HelperRecord.parse(record), rec.pid == Int32(pid) else { return false }
    return head.lowercased().hasPrefix(rec.commit) || rec.commit.hasPrefix(head.lowercased())
  }

  /// The running helper has no record, a record of another process, or one of other code than `head`: kickstart it (once per commit).
  /// nil when it runs `head`, or is not running (nothing old to replace).
  public func restartIfStale(head: String, record: Data?) -> (from: String, answer: AutoUpdate.MainRestart)? {
    guard case .running(let pid) = SuperviseAgentRunner.state(uid: uid, via: run) else { return nil }
    let rec = HelperRecord.parse(record)
    if let rec, rec.pid == Int32(pid), head.lowercased().hasPrefix(rec.commit) || rec.commit.hasPrefix(head.lowercased()) { return nil }
    return (from: rec?.commit ?? "unknown", answer: restart(for: head))
  }
}
