import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// #1588: a thread whose pane Talos cannot type into (a row under the input box, the deaf-thread alarm told) and whose pane repaints
/// reads as busy for ever, so the app's updater waited its 2 hours on it and gave up, every cycle. When a message owed to it is what the
/// guard keeps refusing, and no turn of ours runs and nobody types, that is not work: it does not hold the update. Every other deaf pane
/// still does (a turn Talos did not start looks the same from outside).
@Suite("The updater's look: a deaf thread with a refused message is not busy", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerUpdateDeafHoldTests {
  static let hold: UpdateWaitReason = .thread(id: "trip", .busy)
  static let stuck = ["FAKE_REAL_START": "screen:unknown-menu-under-box", "FAKE_REAL_TICK": "1"]

  /// A thread "trip" up and reading busy on a repainting pane; `env` says what its pane shows. The tmux shim lets a test name the clients.
  static func make(_ env: [String: String] = stuck, noticeAfter: Double = 1.5, _ body: (WorkerRig, NoticeLog) throws -> Void) throws {
    let r = try WorkerRig(scenario: "worker-real.sh", extraEnv: env)
    defer { r.teardown() }
    r.tmuxBin = try SuggestionScreen.shim(dir: r.root, tmux: Rig.tmuxPath!)
    r.makeManager()
    let log = NoticeLog()
    r.trackNotices(log)
    r.mgr.tune {
      $0.deafAfter = (noticeAfter, 600, 1.5)
      $0.busyWindow = 5
    }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(10) { r.entry("trip")?.state == "busy" }, "control: the repainting pane reads as busy")
    try body(r, log)
  }

  static func look(_ r: WorkerRig) -> [UpdateWaitReason] { r.mgr.autoUpdateLook().notQuiet }

  @Test func aDeafRepaintingThreadWhoseMessageIsRefusedDoesNotHoldTheUpdate() throws {
    try Self.make { r, log in
      #expect(r.wait(10) { log.all.count == 1 }, "the thread was told it cannot be typed into: \(log.all)")
      #expect(r.wait(5) { Self.look(r).isEmpty }, "\(Self.look(r))")
    }
  }

  @Test func aDeafThreadNotYetToldStillHolds() throws {
    try Self.make(noticeAfter: 600) { r, _ in
      usleep(2_500_000)  // timing-ok: the time passing without the alarm telling is the behaviour under test
      #expect(Self.look(r) == [Self.hold], "the alarm has not said it is deaf: a busy read still holds")
    }
  }

  @Test func aRealTurnOnADeafThreadStillHolds() throws {
    try Self.make { r, log in
      #expect(r.wait(10) { log.all.count == 1 }, "\(log.all)")
      r.mgr.queue.sync { r.mgr.rt["trip"]?.entry.turn_started_at = ISOTime.string(Date().timeIntervalSince1970) }
      #expect(Self.look(r) == [Self.hold], "a turn Talos started is running")
    }
  }

  /// R1-2: someone typing in an attached client is a person at the pane, not a stuck retry.
  @Test func ownerKeysInAnAttachedClientStillHold() throws {
    try Self.make { r, log in
      #expect(r.wait(10) { log.all.count == 1 }, "\(log.all)")
      #expect(r.wait(5) { Self.look(r).isEmpty }, "control: nobody typing, it does not hold: \(Self.look(r))")
      func typed(secondsAgo: Double) throws {
        let t = Date().timeIntervalSince1970 - secondsAgo
        try "\(t) \(WorkerSpec.tmuxName("trip"))\n".write(toFile: r.root + "/clients", atomically: true, encoding: .utf8)
      }
      try typed(secondsAgo: 5)
      #expect(Self.look(r) == [Self.hold], "a key five seconds ago")
      try typed(secondsAgo: 600)
      #expect(Self.look(r).isEmpty, "a key ten minutes ago is not typing now: \(Self.look(r))")
    }
  }

  /// R1-2 and R1-1 (accepted for now): the pointer was delivered before the strange row appeared. A turn is on file, so it holds; with that
  /// cleared (a turn Talos did not start, nothing owed) a deaf busy pane still holds, as it cannot be told from one. The owner hears of it
  /// after 3 give-ups (the next test).
  static let delivered = ["FAKE_REAL_TICK": "1", "FAKE_REAL_THEN": "unknown-menu-under-box"]

  @Test func aDeafBusyPaneWithNothingOwedStillHolds() throws {
    let switchFile = TestTemp.base + "talos-deafhold-\(UUID().uuidString.prefix(6))"
    defer { unlink(switchFile) }
    try Self.make(Self.delivered.merging(["FAKE_REAL_SWITCH": switchFile]) { _, b in b }) { r, log in
      #expect(r.wait(10) { r.entry("trip")?.turn_started_at != nil }, "control: the pointer went in")
      FileManager.default.createFile(atPath: switchFile, contents: nil)
      #expect(r.wait(10) { log.all.count == 1 }, "the row appeared and the thread was told: \(log.all)")
      #expect(Self.look(r) == [Self.hold], "the delivered turn holds")
      r.mgr.queue.sync {
        r.mgr.rt["trip"]?.entry.turn_started_at = nil
        r.mgr.rt["trip"]?.pendingPointer = false
      }
      #expect(Self.look(r) == [Self.hold], "nothing owed: a busy deaf pane holds")
    }
  }
}

/// The updater itself, on a real thread session (not only the look).
@Suite("Automatic update past a deaf thread", .serialized, .enabled(if: Rig.hasTmux))
struct DeafThreadUpdateTests {
  typealias UpdRig = AutoUpdaterTests.Rig

  static func updater(_ ur: UpdRig, _ r: WorkerRig) throws -> AutoUpdater {
    try ur.publish()
    let mgr = r.mgr!
    let u = ur.updater(look: { mgr.autoUpdateLook().notQuiet.map(\.logToken) }, realSwap: true, hooks: { $0.threadName = { mgr.displayName(ofThread: $0) } })
    u.tick()
    #expect(u.status.pendingVersion == "1.5.0")
    return u
  }

  @Test func theUpdateGoesInPastAThreadStuckOnARefusedMessage() throws {
    try WorkerUpdateDeafHoldTests.make { r, log in
      #expect(r.wait(10) { log.all.count == 1 }, "\(log.all)")
      let ur = try UpdRig()
      let u = try Self.updater(ur, r)
      for _ in 0..<16 {
        ur.clock.edit { $0 += 30 }
        u.tick()
        if !ur.spawns.get().isEmpty { break }
      }
      #expect(ur.spawns.get().count == 1, "the update went in: \(u.status)\n\(ur.audit())")
      #expect(!ur.audit().contains("gave_up_waiting"), "\(ur.audit())")
    }
  }

  @Test func aThreadThatStaysHeldIsNamedToTheOwnerAfterThreeGiveUps() throws {
    let switchFile = TestTemp.base + "talos-deafheld-\(UUID().uuidString.prefix(6))"
    defer { unlink(switchFile) }
    try WorkerUpdateDeafHoldTests.make(WorkerUpdateDeafHoldTests.delivered.merging(["FAKE_REAL_SWITCH": switchFile]) { _, b in b }) { r, log in
      #expect(r.wait(10) { r.entry("trip")?.turn_started_at != nil }, "control: the pointer went in")
      FileManager.default.createFile(atPath: switchFile, contents: nil)
      #expect(r.wait(10) { log.all.count == 1 }, "\(log.all)")
      let ur = try UpdRig()
      let u = try Self.updater(ur, r)
      for _ in 0..<3 {
        ur.clock.edit { $0 += AutoUpdate.quietCap + 100 }
        u.tick()
        ur.clock.edit { $0 += AutoUpdate.checkEvery }
        u.tick()
      }
      #expect(ur.spawns.get().isEmpty, "held: nothing installed")
      let held = ur.posts.get().filter { $0.contains("has not installed") }
      let name = r.mgr.displayName(ofThread: "trip")
      #expect(held == [AutoUpdate.heldLine("1.5.0", clause: "your agent is busy", thread: name)], "\(ur.posts.get())")
      #expect(held.first?.contains(name) == true)
    }
  }
}
