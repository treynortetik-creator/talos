import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// #1588: a thread whose pane Talos cannot type into (a row under the input box, listed by the deaf-thread alarm) and whose pane repaints
/// reads as busy for ever, so the app's updater waited its 2 hours on it and gave up, every cycle. When a message owed to it is what the
/// guard keeps refusing, and no turn of ours runs and nobody types, that is not work: it does not hold the update. Every other deaf pane
/// still does (a turn Talos did not start looks the same from outside).
@Suite("The updater's look: a deaf thread with a refused message is not busy", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerUpdateDeafHoldTests {
  static let hold: UpdateWaitReason = .thread(id: "trip", .busy)
  static let stuck = ["FAKE_REAL_START": "screen:unknown-menu-under-box", "FAKE_REAL_TICK": "1"]

  /// A thread "trip" up and reading busy on a repainting pane; `env` says what its pane shows. The tmux shim lets a test name the clients.
  static func make(_ env: [String: String] = stuck, noticeAfter: Double = 1.5, _ body: (WorkerRig) throws -> Void) throws {
    let r = try WorkerRig(scenario: "worker-real.sh", extraEnv: env)
    defer { r.teardown() }
    r.tmuxBin = try SuggestionScreen.shim(dir: r.root, tmux: Rig.tmuxPath!)
    r.makeManager()
    r.mgr.tune {
      $0.deafAfter = (noticeAfter, 600, 1.5)
      $0.deafAtWork = (0, 0)  // the session has only just started
      $0.busyWindow = 5
    }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(10) { r.entry("trip")?.state == "busy" }, "control: the repainting pane reads as busy")
    try body(r)
  }

  static func look(_ r: WorkerRig) -> [UpdateWaitReason] { r.mgr.autoUpdateLook().notQuiet }

  @Test func aDeafThreadNotYetToldStillHolds() throws {
    try Self.make(noticeAfter: 600) { r in
      usleep(2_500_000)  // timing-ok: the time passing without the alarm telling is the behaviour under test
      #expect(Self.look(r) == [Self.hold], "the alarm has not said it is deaf: a busy read still holds")
    }
  }

  @Test func aRealTurnOnADeafThreadStillHolds() throws {
    try Self.make { r in
      #expect(r.wait(10) { r.mgr.queue.sync { r.mgr.rt["trip"]?.deaf.watch.noticed == true } }, "\(r.why("trip"))")
      r.mgr.queue.sync { r.mgr.rt["trip"]?.entry.turn_started_at = ISOTime.string(Date().timeIntervalSince1970) }
      #expect(Self.look(r) == [Self.hold], "a turn Talos started is running")
    }
  }

  /// R1-2: someone typing in an attached client is a person at the pane, not a stuck retry.
  @Test func ownerKeysInAnAttachedClientStillHold() throws {
    try Self.make { r in
      #expect(r.wait(10) { r.mgr.queue.sync { r.mgr.rt["trip"]?.deaf.watch.noticed == true } }, "\(r.why("trip"))")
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
    try WorkerUpdateDeafHoldTests.make { r in
      #expect(r.wait(10) { r.mgr.queue.sync { r.mgr.rt["trip"]?.deaf.watch.noticed == true } }, "\(r.why("trip"))")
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

}
