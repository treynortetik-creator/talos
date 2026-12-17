import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// Update now and the thread agents: Main's turn and a busy thread agent are both waited for as long as they run (until the 2 hours every wait has), and
/// "Update now anyway" is the only way past a thread. The same real rig as ForcedUpdateWaitTests.
@Suite("Update now: thread agents are waited for like Main", .serialized)
struct ForcedThreadWaitTests {
  typealias Rig = AutoUpdaterTests.Rig

  static let busyThread = "thread ari_s_cc_skill busy"

  static func ready(_ r: Rig, real: Bool = true, options: (@Sendable (inout AutoUpdater.Options) -> Void)? = nil) throws -> AutoUpdater {
    try r.publish()
    let u = r.updater(
      realSwap: real, options: options,
      hooks: { h in
        h.draftPlan = { .none }
        h.threadName = { $0 == "ari_s_cc_skill" ? "Ari Skill" : $0 }
      })
    u.tick()
    #expect(u.status.pendingVersion == "1.5.0")
    return u
  }

  static func steps(_ r: Rig, _ u: AutoUpdater, _ n: Int) {
    for _ in 0..<n { ForcedUpdateWaitTests.step(r, u) }
  }

  /// Inside the updater's own folder, which only this app can open.
  var markerPath: (Rig) -> String { { $0.home + "/auto-update/update-interrupted.json" } }

  /// "Update now anyway" names the busy thread for the bridge (the Send again card), as before.
  @Test func updateNowAnywayWritesTheListOfCutOffThreadsPrivately() throws {
    let r = try Rig()
    r.busy.set([Self.busyThread])
    let u = try Self.ready(r)
    u.updateNow()
    u.queue.sync {}
    Self.steps(r, u, 4)
    u.skipThreadWait()
    u.queue.sync {}
    Self.steps(r, u, 5)
    #expect(r.spawns.get().count == 1, "\(u.status)\n\(r.audit())")
    func mode(_ p: String) -> Int { ((try? FileManager.default.attributesOfItem(atPath: p)[.posixPermissions]) as? Int) ?? -1 }
    #expect(mode(markerPath(r)) == 0o600, "the file is the app's alone")
    #expect(mode(r.home + "/auto-update") == 0o700, "and so is its folder")
    let raw = try String(contentsOfFile: markerPath(r), encoding: .utf8)
    let o = try #require(try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any])
    #expect(o["threads"] as? [String] == ["ari_s_cc_skill"] && o["v"] as? Int == 1 && o["at"] is String)
    let commit = try #require(o["commit"] as? String)
    #expect(commit.count == 40 && commit.allSatisfy { $0.isHexDigit }, "bound to the release's commit, not its version name: \(commit)")
    #expect(o["version"] as? String == "1.5.0")
    #expect(r.audit().contains("update_interrupted threads=ari_s_cc_skill"))
  }

  /// Old code: the failed write was logged and the update went on, cutting the thread off with no list to send it again from.
  @Test func updateNowAnywayStopsBeforeUpdatingWhenTheListCannotBeSaved() throws {
    let r = try Rig()
    r.busy.set([Self.busyThread])
    // a folder where the list goes (with something in it): the list cannot be written there
    try FileManager.default.createDirectory(atPath: markerPath(r), withIntermediateDirectories: true)
    try "x".write(toFile: markerPath(r) + "/keep", atomically: true, encoding: .utf8)
    let u = try Self.ready(r)
    u.updateNow()
    u.queue.sync {}
    Self.steps(r, u, 2)
    u.skipThreadWait()
    u.queue.sync {}
    Self.steps(r, u, 10)
    #expect(r.spawns.get().isEmpty, "nothing was swapped: \(u.status)\n\(r.audit())")
    #expect(r.head() == r.a && r.branch() == "main", "the code folder is back where it was")
    guard case .failed(let line, _) = u.status else {
      Issue.record("expected a plain failure line, got \(u.status)")
      return
    }
    #expect(line == AutoUpdate.interruptedListLine("1.5.0", old: "1.4.0"), "\(line)")
    #expect(r.audit().contains("update_interrupted result=not_written"))
    // once the list can be written, an Update now goes through
    try FileManager.default.removeItem(atPath: markerPath(r))
    r.busy.set([])
    r.clock.edit { $0 += AutoUpdate.postponeFor }
    u.updateNow()
    u.queue.sync {}
    Self.steps(r, u, 8)
    #expect(r.spawns.get().count == 1, "\(u.status)\n\(r.audit())")
  }

  @Test func severalThreadsAreNamedAsYourThreadAgents() {
    let two = UpdateStatus.ThreadWait(names: ["Trip", "Budget"])
    #expect(two.line == "Waiting for your thread agents to finish")
    #expect(UpdateStatus.ThreadWait(names: [], background: true).line == "Waiting for background work in your threads to finish")
    #expect(UpdateStatus.ThreadWait(names: []).line == "Waiting for your thread agents to finish", "none named and not background work")
    #expect(UpdateStatus.ThreadWait(names: ["Trip", "Trip"]).line == "Waiting for Trip to finish")
    let s = UpdateStatus.waitingForTurn(version: "1.5.0", threads: two)
    #expect(UpdateMenu.title(s) == "Update to 1.5.0: waiting for your thread agents to finish\u{2026}")
    #expect(!UpdateStatus.waitingForTurn(version: "1.5.0", why: ["main running"]).offersSkipThreadWait)
    #expect(UpdateStatus.skipThreadWaitButton == "Update now anyway")
  }

  /// Every reason the background-work look can give, for Main's pane and for a thread's, reads back as the same reason.
  @Test func everyBackgroundLookReasonIsLoggedWhole() throws {
    let table: [BackgroundWork.Proc] = [.init(pid: 10, ppid: 1, name: "claude"), .init(pid: 11, ppid: 10, name: "zsh")]
    let looks: [(Int32?, [Int32], [BackgroundWork.Proc]?, String)] = [
      (10, [], table, "background work: zsh (pid 11)"),
      (nil, [10], table, "thread background work: zsh (pid 11)"),
      (10, [], nil, "the process list could not be read"),
      (nil, [10], nil, "thread background work: the process list could not be read"),
    ]
    for (main, threads, procs, expected) in looks {
      let tokens = ProcTable.waitReasons(mainPane: main, threadPanes: threads, table: procs).map(\.logToken)
      #expect(tokens == [expected])
      #expect(UpdateWaitReason(logToken: expected).isThread == (main == nil), "\(expected)")
    }
    #expect(ProcTable.waitReasons(mainPane: nil, threadPanes: [], table: nil).isEmpty, "no pane, nothing to wait for")
  }

  // MARK: Update now anyway

  // MARK: the automatic path keeps its rules

  @Test func aCleanSwapRemovesAnOldMarker() throws {
    let r = try Rig()
    try FileManager.default.createDirectory(atPath: r.home + "/auto-update", withIntermediateDirectories: true)
    try "{\"v\":1}".write(toFile: markerPath(r), atomically: true, encoding: .utf8)
    let u = try Self.ready(r)  // nothing busy
    u.updateNow()
    u.queue.sync {}
    Self.steps(r, u, 6)
    #expect(r.spawns.get().count == 1)
    #expect(!FileManager.default.fileExists(atPath: markerPath(r)), "no stale list of threads is left for the next start")
  }

  @Test func theReasonWordsSplitMainFromTheThreads() {
    #expect(AutoUpdate.isThreadReason("thread trip busy") && AutoUpdate.isThreadReason("a thread restart is under way"))
    #expect(!AutoUpdate.isThreadReason("main running") && !AutoUpdate.isThreadReason("background work under main"))
    #expect(AutoUpdate.threadId(in: "thread trip busy") == "trip")
    #expect(AutoUpdate.threadId(in: "thread background work: zsh (pid 1)") == nil)
    #expect(AutoUpdate.threadId(in: "main busy") == nil)
  }

  @Test func aLaterPressWhileTheUpdateIsInItsFinalLooksKeepsTheSkipAndTheClock() throws {
    let r = try Rig()
    r.busy.set([Self.busyThread])
    let u = try Self.ready(r)
    u.updateNow()
    u.queue.sync {}
    Self.steps(r, u, 2)
    u.skipThreadWait()
    u.queue.sync {}
    // run to the point where the folder has moved and the final looks begin
    var inFinal = false
    for _ in 0..<12 where !inFinal {
      ForcedUpdateWaitTests.step(r, u)
      u.queue.sync { if case .final = u.phase { inFinal = true } }
      if !r.spawns.get().isEmpty { break }
    }
    guard inFinal else {
      #expect(r.spawns.get().count == 1, "it went through the final looks at once: \(u.status)")
      return
    }
    u.updateNow()  // a second press in the final looks must not reset what the owner already chose
    u.queue.sync {}
    #expect(u.forcedThreads.skip && u.forcedThreads.pressedAt != nil, "the skip stands")
    Self.steps(r, u, 4)
    #expect(r.spawns.get().count == 1, "the busy thread did not hold it again: \(u.status)")
  }
}
