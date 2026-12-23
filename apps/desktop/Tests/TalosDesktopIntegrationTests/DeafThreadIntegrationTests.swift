import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// The deaf-thread alarm through the manager on real panes (a private tmux server): a restart or park in the middle of a told run, and a
/// thread that flaps. The live case (a repainting pane) is in KeyGuardIntegrationTests.
@Suite("The deaf-thread alarm across restarts and flaps", .serialized, .enabled(if: Rig.hasTmux))
struct DeafThreadIntegrationTests {

  /// A thread told it cannot be typed into is parked (a restart or a park, here a switch back to shared) and comes back on a clear pane:
  /// the run's end is not dropped, and the "can message again" line goes once the new pane reads fine (never while there is no pane).
  @Test func aParkInTheMiddleOfAToldRunStillSaysTypingIsBack() throws {
    let switchFile = TestTemp.base + "talos-deaf-park-\(UUID().uuidString.prefix(6))"
    let r = try WorkerRig(scenario: "worker-real.sh", extraEnv: [
      "FAKE_REAL_START": "screen:unknown-menu-under-box", "FAKE_REAL_SWITCH": switchFile, "FAKE_REAL_THEN": "empty-input",
    ])
    defer {
      r.teardown()
      unlink(switchFile)
    }
    let log = NoticeLog()
    r.trackNotices(log)
    let audit = r.root + "/audit.log"
    r.mgr.tune {
      $0.deafAfter = (1.5, 600, 1.5)
      $0.auditLogPath = audit
    }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
    let words = WorkerNotice.deafLine(name: r.mgr.displayName(ofThread: "trip"), id: "trip")
    #expect(r.wait(10) { log.all.count == 1 }, "\(log.all)")
    #expect(log.all.first?.text == words)
    // the owner's park, and the screen is fine from the next session on: the pointer still owed starts a new one at once
    r.mgr.queue.sync { r.mgr.requestPark("trip", reason: "control", byOwner: true) }
    FileManager.default.createFile(atPath: switchFile, contents: nil)
    #expect(r.wait(20) { r.starts.count == 2 }, "the park ended the session and a new one started: starts \(r.starts.count)")
    let back = WorkerNotice.deafBackLine(name: r.mgr.displayName(ofThread: "trip"), id: "trip", handled: .init())
    #expect(r.wait(20) { log.all.count == 2 }, "the recovery of the run the park ended: \(log.all) state=\(r.state("trip")) \(r.why("trip")) \(completeLines(audit).suffix(14))")
    #expect(log.all.last?.text == back, "\(log.all)")
    usleep(1_500_000)
    #expect(log.all.count == 2, "once: \(log.all)")
    #expect(r.mgr.needsYou()["trip"] != WorkerNotice.refusedKind)
  }

  /// A pointer refused tick after tick raises Needs you and the line by itself, though the screen reads are given ten minutes: the guard's
  /// refusals alone carry it (2026-11-29, a Remote Control marker made the guard refuse for 47 minutes with no sign).
  @Test func anOwedPointerTheGuardKeepsRefusingIsToldAndFlaggedWithinTheTries() throws {
    let r = try WorkerRig(scenario: "worker-real.sh", extraEnv: ["FAKE_REAL_START": "screen:unknown-menu-under-box"])
    defer { r.teardown() }
    let log = NoticeLog()
    r.trackNotices(log)
    r.mgr.tune {
      $0.deafAfter = (600, 600, 10)  // the screen reads would say nothing for ten minutes
      $0.deafPointerTries = 4
    }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(15) { r.mgr.needsYou()["trip"] == WorkerNotice.refusedKind }, "\(r.mgr.needsYou()) \(r.why("trip"))")
    let words = WorkerNotice.deafLine(name: r.mgr.displayName(ofThread: "trip"), id: "trip")
    #expect(r.wait(10) { log.all.count == 1 }, "\(log.all)")
    #expect(log.all.first?.text == words)
  }

  /// Five minutes of refusals alert the owner on the thread he reads, once, with plain words (#2105: the quiet line in the stuck thread
  /// alone went unseen for three hours). The alert is a post of its own, apart from the stuck thread's notices.
  @Test func aRunThatReachesNeedsYouAlertsTheOwnerOnceOnTheDefaultThread() throws {
    let r = try WorkerRig(scenario: "worker-real.sh", extraEnv: ["FAKE_REAL_START": "screen:unknown-menu-under-box"])
    defer { r.teardown() }
    let alerts = AlertSpy()
    r.mgr.postAlert = { thread, text in
      alerts.add(thread, text)
      return .sent
    }
    r.mgr.tune { $0.deafAfter = (1.5, 4, 1.5) }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(15) { alerts.all.count == 1 }, "\(alerts.all) \(r.mgr.needsYou()) \(r.why("trip"))")
    let a = alerts.all.first
    #expect(a?.text.hasPrefix("Needs you: Talos has not been able to send anything to the") == true, "\(String(describing: a))")
    #expect(a?.thread == "general")
    usleep(3_000_000)  // timing-ok: nothing more may come
    #expect(alerts.all.count == 1, "once per run: \(alerts.all)")
  }

  /// R1-2: a post that keeps failing is tried 3 times in a run, then given up on.
  @Test func aFailingAlertIsTriedThreeTimesAndThenLeftAlone() throws {
    let r = try WorkerRig(scenario: "worker-real.sh", extraEnv: ["FAKE_REAL_START": "screen:unknown-menu-under-box"])
    defer { r.teardown() }
    let alerts = AlertSpy()
    r.mgr.postAlert = { thread, text in
      alerts.add(thread, text)
      return .failed
    }
    r.mgr.tune {
      $0.deafAfter = (1.5, 4, 1.5)
      $0.deafAlertRetry = 1
    }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(25) { alerts.all.count == 3 }, "\(alerts.all.count) \(r.mgr.needsYou()) \(r.why("trip"))")
    usleep(5_000_000)  // timing-ok: a fourth post would come within a few retries
    #expect(alerts.all.count == 3, "stops after 3: \(alerts.all.count)")
  }

  // MARK: whose message waits (owner-waiting.json, as the bridge writes it)

  /// The strange screen from the start (`screen`), or once `clear` is called the other way round; the lines and the owner's alerts are kept.
  private func deafRig(
    _ env: [String: String] = ["FAKE_REAL_START": "screen:unknown-menu-under-box", "FAKE_REAL_THEN": "empty-input"],
    waits: (notice: Double, needsYou: Double, recover: Double) = (1.5, 3, 1.5),
    _ body: (_ r: WorkerRig, _ log: NoticeLog, _ alerts: AlertSpy, _ flip: () -> Void) throws -> Void
  ) throws {
    let switchFile = TestTemp.base + "talos-deaf-waits-\(UUID().uuidString.prefix(6))"
    let r = try WorkerRig(scenario: "worker-real.sh", extraEnv: env.merging(["FAKE_REAL_SWITCH": switchFile]) { _, b in b })
    defer {
      r.teardown()
      unlink(switchFile)
    }
    let (log, alerts) = (NoticeLog(), AlertSpy())
    Self.listen(r, log, alerts, waits)
    try body(r, log, alerts) { FileManager.default.createFile(atPath: switchFile, contents: nil) }
  }

  private static func listen(
    _ r: WorkerRig, _ log: NoticeLog, _ alerts: AlertSpy, _ waits: (notice: Double, needsYou: Double, recover: Double)
  ) {
    r.trackNotices(log)
    r.mgr.postAlert = { thread, text in
      alerts.add(thread, text)
      return .sent
    }
    r.mgr.tune { $0.deafAfter = waits }
  }

  /// `since`: when the oldest unread message of the owner's own came; nil: none waits, or it was read.
  private func says(_ r: WorkerRig, since: Double?, at: Double = Date().timeIntervalSince1970) throws {
    let threads = since.map { ["trip": Int($0 * 1000)] } ?? [:]
    try JSONSerialization.data(withJSONObject: ["v": 1, "at": Int(at * 1000), "threads": threads] as [String: Any])
      .write(to: URL(fileURLWithPath: r.talosHome + "/" + OwnerWaiting.name), options: .atomic)
  }

  private func flagged(_ r: WorkerRig) -> Bool { r.mgr.needsYou()["trip"] == WorkerNotice.refusedKind }
  /// The events the Mac's banner is shown for.
  private func banners(_ r: WorkerRig) -> Int {
    r.allEvents.filter { $0 == .needsYou(thread: "trip", prompt: WorkerNotice.refusedKind) }.count
  }
  private func savedSince(_ r: WorkerRig) -> Double? {
    DeafThreadsFile.runs(DeafThreadsFile.read(talosHome: r.talosHome), now: Date().timeIntervalSince1970)["trip"]
  }

  /// The menu line goes when the message is read and comes back for the next one that is stuck; the banner is shown once a run.
  @Test func theMenuLineFollowsTheMessageAndTheBannerComesOnce() throws {
    try deafRig { r, _, _, _ in
      try says(r, since: Date().timeIntervalSince1970 - 120)
      r.mgr.startTicking()
      try r.wake("trip")
      #expect(r.wait(15) { banners(r) == 1 && r.mgr.needsYouSaid()["trip"] == WorkerNotice.refusedKind }, "\(r.allEvents) \(r.why("trip"))")
      try says(r, since: nil)
      #expect(r.wait(10) { r.mgr.needsYouSaid().isEmpty }, "read: \(r.mgr.needsYouSaid())")
      #expect(flagged(r), "the flag stays: \(r.mgr.needsYou())")
      try says(r, since: Date().timeIntervalSince1970 - 120)
      #expect(r.wait(10) { r.mgr.needsYouSaid()["trip"] == WorkerNotice.refusedKind }, "\(r.mgr.needsYouSaid())")
      usleep(1_500_000)  // timing-ok: nothing may come
      #expect(banners(r) == 1, "once a run: \(r.allEvents)")
    }
  }

  /// The owner writes to a thread that is already flagged (the bridge holds the message and no pointer may come): the line and the alert
  /// come once it has waited, not before, and its clearing is told.
  @Test func anOwnerMessageThatComesLaterIsToldOnceItHasWaited() throws {
    try deafRig { r, log, alerts, flip in
      r.mgr.tune { $0.deafOwnerWait = 4 }
      try says(r, since: nil)
      r.mgr.startTicking()
      try r.wake("trip")
      #expect(r.wait(15) { flagged(r) }, "\(r.why("trip"))")
      #expect(log.all.isEmpty && alerts.all.isEmpty && banners(r) == 0, "\(log.all) \(alerts.all) \(r.allEvents)")
      r.mgr.queue.sync { r.mgr.dropOwed("trip") }  // its deadline has passed: the message is parked, still unread
      let sent = Date().timeIntervalSince1970
      try says(r, since: sent)
      #expect(r.wait(20) { log.all.count == 1 && alerts.all.count == 1 }, "\(log.all) \(alerts.all)")
      #expect(Date().timeIntervalSince1970 - sent >= 4, "not before it has waited")
      #expect(r.wait(5) { r.mgr.needsYouSaid()["trip"] == WorkerNotice.refusedKind }, "the menu line: \(r.mgr.needsYouSaid())")
      #expect(banners(r) == 1, "\(r.allEvents)")
      #expect(log.all.first?.text == WorkerNotice.deafLine(name: r.mgr.displayName(ofThread: "trip"), id: "trip"))
      flip()
      #expect(r.wait(15) { log.all.count == 2 }, "\(log.all)")
      #expect(log.all.last?.text == WorkerNotice.deafBackLine(name: r.mgr.displayName(ofThread: "trip"), id: "trip", handled: .init()))
    }
  }

  /// The pointer went in and then the strange screen came, before the session read the message: typed is not read.
  @Test func aMessageTypedForButNotReadIsStillTold() throws {
    try deafRig(["FAKE_REAL_THEN": "unknown-menu-under-box"]) { r, log, alerts, flip in
      try says(r, since: Date().timeIntervalSince1970 - 120)
      r.mgr.startTicking()
      try r.wake("trip")
      #expect(r.wait(15) { r.mgr.queue.sync { r.mgr.rt["trip"].map { !$0.pendingPointer && $0.entry.turn_started_at != nil } == true } }, "control: the pointer went in: \(r.why("trip"))")
      flip()
      #expect(r.wait(20) { log.all.count == 1 && alerts.all.count == 1 }, "\(log.all) \(alerts.all)")
    }
  }

  /// An Enter that may have answered a prompt holds the pointer with none of what the wake said: the owner still hears of the message.
  @Test func aMessageBehindAnUncertainEnterIsStillTold() throws {
    try deafRig { r, _, alerts, _ in
      try says(r, since: Date().timeIntervalSince1970 - 120)
      r.mgr.startTicking()
      try r.wake("trip")
      #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
      r.mgr.queue.sync {
        r.mgr.rt["trip"]?.owed = OwedState(until: Date().timeIntervalSince1970 + 600)
        r.mgr.rt["trip"]?.owed.enterUncertain = true
      }
      #expect(r.wait(20) { alerts.all.count == 1 }, "\(alerts.all) \(r.mgr.needsYou())")
    }
  }

  /// The session reads the message while the Mac is asking where the alert goes: it is not posted, and that is no failed post.
  @Test func anAlertWhoseMessageIsReadMeanwhileIsNotPosted() throws {
    try deafRig { r, _, alerts, _ in
      try says(r, since: Date().timeIntervalSince1970 - 120)
      let path = r.talosHome + "/" + OwnerWaiting.name
      let asked = AlertSpy()
      r.mgr.alertThread = {
        asked.add("asked", "")
        try? Data("{\"v\":1,\"at\":1,\"threads\":{}}".utf8).write(to: URL(fileURLWithPath: path), options: .atomic)
        return "general"
      }
      r.mgr.startTicking()
      try r.wake("trip")
      #expect(r.wait(15) { asked.all.count == 1 }, "\(r.mgr.needsYou()) \(r.why("trip"))")
      usleep(2_000_000)  // timing-ok: nothing may come
      #expect(alerts.all.isEmpty && asked.all.count == 1, "\(alerts.all) \(asked.all)")
      let d = r.mgr.queue.sync { r.mgr.rt["trip"]?.deaf }
      #expect(d?.alerted == false && d?.alertFailures == 0, "a later message can still be told")
    }
  }

  /// A relaunch of the app with nothing waiting: still flagged at once, since the same moment, and nothing posted then or when it clears.
  /// The waits after it are long, so only what was kept can flag it.
  @Test func aRelaunchKeepsTheFlagOfAThreadNobodyWasToldAbout() throws {
    try deafRig(waits: (1.5, 600, 1.5)) { r, log, alerts, flip in
      try says(r, since: nil)
      r.mgr.startTicking()
      try r.wake("trip")
      #expect(r.wait(15) { savedSince(r) != nil }, "\(r.why("trip"))")
      let since = try #require(savedSince(r))
      r.makeManager()
      Self.listen(r, log, alerts, (500, 600, 1.5))
      r.firstTick()
      #expect(savedSince(r) == since, "the flag never drops out, and its time is the same")
      #expect(r.mgr.queue.sync { r.mgr.rt["trip"]?.deaf.watch.noticed == true && r.mgr.rt["trip"]?.deaf.told == false })
      r.mgr.startTicking()
      usleep(2_000_000)  // timing-ok: nothing may come
      #expect(savedSince(r) == since)
      flip()
      #expect(r.wait(15) { savedSince(r) == nil }, "it clears as ever")
      usleep(1_500_000)  // timing-ok: nothing may come
      #expect(log.all.isEmpty && alerts.all.isEmpty, "\(log.all) \(alerts.all)")
    }
  }

}

/// The owner's alert posts a run made, in order.
final class AlertSpy: @unchecked Sendable {
  private let lock = NSLock()
  private var items: [(thread: String, text: String)] = []
  func add(_ thread: String, _ text: String) { lock.lock(); items.append((thread, text)); lock.unlock() }
  var all: [(thread: String, text: String)] { lock.lock(); defer { lock.unlock() }; return items }
}
