import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// #1806: a kit put in place by hand leaves the launchd helper (SDK Main and the hub) on the code it started with.
@Suite("Stale launchd helper", .serialized)
struct StaleHelperTests {
  /// A fake launchd: one helper with a pid; `kickstart -k` replaces the process (new pid). Never the real launchctl.
  final class FakeLaunchd: @unchecked Sendable {
    let pid = AutoUpdaterTests.Box(100)
    let running = AutoUpdaterTests.Box(true)
    /// `kickstart` runs into its time limit and the old process stays.
    let stuck = AutoUpdaterTests.Box(false)
    let calls = AutoUpdaterTests.Box<[String]>([])
    var run: SuperviseAgentRunner.Run {
      { [self] argv, _, _ in
        calls.edit { $0.append(argv.dropFirst().joined(separator: " ")) }
        if argv.contains("print") {
          if !running.get() { return RunResult(status: 113, stdout: Data(), stderr: Data(), timedOut: false) }
          return RunResult(status: 0, stdout: Data("state = running\n\tpid = \(pid.get())\n".utf8), stderr: Data(), timedOut: false)
        }
        if argv.contains("kickstart") {
          if stuck.get() { return RunResult(status: 1, stdout: Data(), stderr: Data(), timedOut: true) }
          pid.edit { $0 += 1 }
        }
        return RunResult(status: 0, stdout: Data(), stderr: Data(), timedOut: false)
      }
    }
  }

  static let old = "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0"
  static let new = "0123456789abcdef0123456789abcdef01234567"

  static func record(pid: Int, commit: String) -> Data { Data(#"{"pid":\#(pid),"commit":"\#(commit)","started_at":"2026-12-16T10:00:00.000Z"}"#.utf8) }

  // the real bug: a helper started before the install; its bridge was respawned and reports the NEW commit, so only the helper's own record tells
  @Test func anOldHelperProcessWhoseBridgeReportsTheNewCommitIsReplacedAndTheNewOneRecordsTheNewCommit() throws {
    for before: Data? in [nil, Self.record(pid: 100, commit: Self.old)] {
      let l = FakeLaunchd()
      let r = SdkHelperRestarter(uid: 501, via: l.run)
      let hit = r.restartIfStale(head: Self.new, record: before)
      #expect(hit?.answer == .started)
      #expect(hit?.from == (before == nil ? "unknown" : Self.old))
      #expect(l.pid.get() == 101, "the helper process was replaced")
      #expect(l.calls.get().contains { $0.hasPrefix("kickstart -k gui/501/com.talos.supervise") })
      // the new helper wrote its own record: nothing more to do, and no second kick
      let r2 = SdkHelperRestarter(uid: 501, via: l.run)
      #expect(r2.restartIfStale(head: Self.new, record: Self.record(pid: 101, commit: Self.new)) == nil)
      #expect(l.pid.get() == 101)
    }
  }

  @Test func aHelperOnTheKitsCommitWithItsOwnRecordIsLeftAlone() throws {
    let l = FakeLaunchd()
    let r = SdkHelperRestarter(uid: 501, via: l.run)
    #expect(r.restartIfStale(head: Self.new, record: Self.record(pid: 100, commit: String(Self.new.prefix(12)))) == nil)
    #expect(l.pid.get() == 100 && !l.calls.get().contains { $0.hasPrefix("kickstart") })
  }

  @Test func sdkBusyReadsMainsTurnTheThreadsTurnsAndATornRegistry() throws {
    let home = NSTemporaryDirectory() + "talos-testtemp-\(UUID().uuidString)"
    try FileManager.default.createDirectory(atPath: home + "/run", withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: home) }
    #expect(!HelperRecord.sdkBusy(home: home))
    try Data(#"{"pid":\#(getpid()),"at":1,"busy":true}"#.utf8).write(to: URL(fileURLWithPath: home + "/" + MainSdkLive.file))
    #expect(HelperRecord.sdkBusy(home: home), "SDK Main mid-turn")
    try Data(#"{"pid":\#(Int32.max),"at":1,"busy":true}"#.utf8).write(to: URL(fileURLWithPath: home + "/" + MainSdkLive.file))
    #expect(!HelperRecord.sdkBusy(home: home), "the helper died mid-turn")
    try Data(#"{"pid":\#(getpid()),"at":1,"busy":false}"#.utf8).write(to: URL(fileURLWithPath: home + "/" + MainSdkLive.file))
    #expect(!HelperRecord.sdkBusy(home: home))
    try Data(#"{"v":1,"threads":{"trip":{"state":"busy"}}}"#.utf8).write(to: URL(fileURLWithPath: SdkHandoff.workersPath(talosHome: home)))
    #expect(HelperRecord.sdkBusy(home: home), "an SDK thread mid-turn")
    try Data(#"{"v":1,"threads":{"trip":{"state":"live"}}}"#.utf8).write(to: URL(fileURLWithPath: SdkHandoff.workersPath(talosHome: home)))
    #expect(!HelperRecord.sdkBusy(home: home))
    try Data("not json".utf8).write(to: URL(fileURLWithPath: SdkHandoff.workersPath(talosHome: home)))
    #expect(HelperRecord.sdkBusy(home: home), "unreadable: not a moment to kill it")
  }

  // a planted link is never a record: it reads as none, and a helper without a record is stale
  @Test func aSymlinkedRecordIsNotTrustedAndTheHelperIsKicked() throws {
    let home = NSTemporaryDirectory() + "talos-testtemp-\(UUID().uuidString)"
    try FileManager.default.createDirectory(atPath: home + "/run", withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: home) }
    let forged = home + "/forged.json"
    try Self.record(pid: 100, commit: Self.new).write(to: URL(fileURLWithPath: forged))
    try FileManager.default.createSymbolicLink(atPath: home + "/" + HelperRecord.file, withDestinationPath: forged)
    #expect(HelperRecord.read(home: home) == nil, "a link is no record")
    let l = FakeLaunchd()
    let r = SdkHelperRestarter(uid: 501, via: l.run)
    #expect(r.restartIfStale(head: Self.new, record: HelperRecord.read(home: home)) != nil)
    #expect(l.pid.get() == 101, "the forged record kept nothing alive")
    try FileManager.default.removeItem(atPath: home + "/" + HelperRecord.file)
    try Self.record(pid: 100, commit: Self.new).write(to: URL(fileURLWithPath: home + "/" + HelperRecord.file))
    #expect(HelperRecord.read(home: home) != nil, "a plain file is read")
  }

  /// The launch: busy SDK work holds the restart; once quiet, two looks later, exactly one kickstart.
  private func launchRun(_ r: AutoUpdaterTests.Rig, commit: String, busy: AutoUpdaterTests.Box<Bool>, asked: AutoUpdaterTests.Box<[String]>) -> AutoUpdater {
    AutoUpdaterCatchupTests.launch(r, commit: commit, hooks: { h in
      h.helperBusy = { [busy] in busy.get() }
      h.restartStaleHelper = { [asked] head in
        asked.edit { $0.append(head) }
        return (from: Self.old, answer: .started)
      }
    })
  }

  @Test func theLaunchWaitsForSdkMainToBeQuietThenRestartsOnceAndLogsIt() throws {
    let r = try AutoUpdaterTests.Rig()
    let asked = AutoUpdaterTests.Box<[String]>([])
    let busy = AutoUpdaterTests.Box(true)
    let u = launchRun(r, commit: r.a, busy: busy, asked: asked)
    AutoUpdaterCatchupTests.drive(r, u, max: 5)
    #expect(asked.get().isEmpty, "never while SDK Main is mid-turn")
    busy.set(false)
    u.tick()
    #expect(asked.get().isEmpty, "one quiet look is not enough")
    AutoUpdaterCatchupTests.drive(r, u, max: 5)
    #expect(asked.get() == [r.a], "exactly once")
    #expect(r.audit().contains("auto_update helper_restarted") && r.audit().contains("why=stale"))
  }

  @Test func aBusyCliMainOrPaneThreadHoldsTheRestart() throws {
    let r = try AutoUpdaterTests.Rig()
    let asked = AutoUpdaterTests.Box<[String]>([])
    let look = AutoUpdaterTests.Box<[String]>(["main_active"])  // the updater's own look: Main's pane or a thread's pane is busy
    let u = AutoUpdaterCatchupTests.launch(r, commit: r.a, hooks: { h in
      h.look = { [look] in look.get() }
      h.restartStaleHelper = { [asked] head in
        asked.edit { $0.append(head) }
        return (from: Self.old, answer: .started)
      }
    })
    AutoUpdaterCatchupTests.drive(r, u, max: 6)
    #expect(asked.get().isEmpty, "a busy look holds the kick, however long it lasts")
    look.set([])
    AutoUpdaterCatchupTests.drive(r, u, max: 5)
    #expect(asked.get() == [r.a], "then exactly one")
  }

  // #1806 (b): the switch's check is a fresh attempt, honours busy SDK work, and reports the real outcome
  private func prepare(_ r: AutoUpdaterTests.Rig, _ answer: SdkHelperRestarter.SwitchKick?, asked: AutoUpdaterTests.Box<[String]>, noKit: Bool = false) -> SdkSwitchPrep {
    let u = AutoUpdaterCatchupTests.launch(r, commit: r.a, hooks: { h in
      if noKit { h.checkout = { nil } }
      h.kickHelperForSwitch = { [asked] head in asked.edit { $0.append(head) }; return answer ?? .current }
    })
    return u.prepareSdkSwitch()
  }

  @Test func aBusyStaleHelperHoldsAndACurrentOneOrNoKitIsReady() throws {
    let r = try AutoUpdaterTests.Rig()
    let asked = AutoUpdaterTests.Box<[String]>([])
    #expect(prepare(r, .busy, asked: asked) == .busy)
    #expect(prepare(r, .current, asked: asked) == .ready)
    #expect(!r.audit().contains("helper_restarted"))
    let before = asked.get().count
    #expect(prepare(r, .busy, asked: asked, noKit: true) == .ready && asked.get().count == before, "no kit, no ask")
  }

  // the restarter itself: stale and quiet kicks (fresh, even after a refused answer for this head); current or busy does not
  @Test func theSwitchKickRetriesARefusedHeadAndWaitsOutBusyWork() throws {
    let l = FakeLaunchd()
    let r = SdkHelperRestarter(uid: 501, via: l.run)
    #expect(r.restartForSwitch(head: Self.new, record: nil, busy: true) == .busy)
    #expect(l.pid.get() == 100, "never while busy")
    #expect(r.restartForSwitch(head: Self.new, record: Self.record(pid: 100, commit: Self.new), busy: true) == .current, "a current helper is left alone, busy or not")
    let first = r.restartForSwitch(head: Self.new, record: nil, busy: false)
    let second = r.restartForSwitch(head: Self.new, record: nil, busy: false)
    #expect(first == .kicked(from: "unknown", answer: .started) && second == first)
    #expect(l.pid.get() == 102, "each attempt is a real kick, not the answer cached for the commit")
    l.running.set(false)
    #expect(r.restartForSwitch(head: Self.new, record: nil, busy: false) == .current, "not running: nothing old to replace")
  }

  // the switch must not go on while the old process is still the one that would host Main
  @Test func aSwitchKickThatTimesOutWithTheOldProcessStillThereIsRefusedAndTriedAgain() throws {
    let l = FakeLaunchd()
    let r = SdkHelperRestarter(uid: 501, via: l.run, newProcessWait: 0)
    let old = Self.record(pid: 100, commit: Self.old)
    l.stuck.set(true)
    #expect(r.restartForSwitch(head: Self.new, record: old, busy: false) == .kicked(from: Self.old, answer: .refused))
    #expect(l.pid.get() == 100)
    #expect(l.calls.get().filter { $0.hasPrefix("kickstart") }.count == 2, "tried once more before it is given up")
    #expect(r.restart(for: "update") == .refused, "an update's restart that timed out on the old process is no start either")
    let came = SdkHelperRestarter(uid: 501, via: l.run, newProcessWait: 0, started: { _ in .distantFuture })
    #expect(came.restart(for: "update") == .started, "a new process after the timeout counts")
    l.stuck.set(false)
    #expect(r.restartForSwitch(head: Self.new, record: old, busy: false) == .kicked(from: Self.old, answer: .started))
    #expect(l.pid.get() == 101)
  }
}
