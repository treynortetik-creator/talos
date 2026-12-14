import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// #1484: a thread session held only by a draft, keys or a busy read, whose pane has not changed for 30 minutes and which no attached
/// client has typed into for as long, does not hold the launch catch-up (`autoUpdateLook(staleHoldAfter:)`). The ordinary update's look
/// never falls through, and nothing falls through while a turn is on or the pane asks the owner. The awake clock is the test's own: a
/// real clock plus an offset, so the tmux reads stay real and the 30 minutes pass at once.
@Suite("Catch-up: a stale hold on a thread session falls through", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerUpdateStaleHoldTests {
  static let limit = 1800.0
  static let hold: UpdateWaitReason = .thread(id: "trip", .busy)

  struct Case {
    let r: WorkerRig
    let m: WorkerManager
    let offset: UpdateBox<Double>
    func look(stale: Double? = WorkerUpdateStaleHoldTests.limit) -> [UpdateWaitReason] { m.autoUpdateLook(staleHoldAfter: stale).notQuiet }
    /// One catch-up look with `set` done in the same turn of the manager's queue: its own tick cannot undo the hold in between.
    func quiet(after set: () -> Void) -> Bool { m.queue.sync { set(); return m.updateQuiet("trip", staleAfter: WorkerUpdateStaleHoldTests.limit) } }
    func passMinutes(_ n: Double) { offset.value += n * 60 }
    func fellThrough() -> [String] { r.audits("catchup_hold_fell_through") }
    func show(_ screen: String) throws { try SuggestionScreen.show(screen, in: r.root) }
  }

  /// A live session "trip" whose pane shows `screen` (the owner's draft unless told otherwise).
  static func make(_ body: (Case) throws -> Void) throws {
    let r = try WorkerRig()
    defer { r.teardown() }
    r.tmuxBin = try SuggestionScreen.shim(dir: r.root, tmux: Rig.tmuxPath!)
    try r.status(governor: "ok")
    let offset = UpdateBox(0.0)
    let m = r.makeManager(idle: 1e7, awake: { Double(DispatchTime.now().uptimeNanoseconds) / 1e9 + offset.value })
    m.tune { $0.auditLogPath = r.auditPath }
    m.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.liveCount("trip") == 1 }, "\(r.why("trip"))")
    let c = Case(r: r, m: m, offset: offset)
    #expect(r.wait(10) { c.look().isEmpty }, "control: quiet before the screen is set: \(c.look())")
    try c.show(try SuggestionScreen.draft())
    #expect(r.wait(5) { c.look() == [hold] }, "a draft holds the first look: \(c.look())")
    try body(c)
  }

  @Test func aDraftHeldPastThirtyMinutesFallsThroughAndIsAuditedOnce() throws {
    try Self.make { c in
      c.passMinutes(31)
      #expect(c.look().isEmpty, "the stale draft does not hold the catch-up")
      _ = c.look()
      #expect(c.fellThrough().count == 1, "audited once, not at every look: \(c.fellThrough())")
      let line = c.fellThrough().first ?? ""
      #expect(line.contains("id=trip") && line.contains("why=draft") && line.contains("age_s="), "\(line)")
      #expect(!c.look(stale: nil).isEmpty, "the ordinary update's look never falls through")
    }
  }

  @Test func aFiveMinuteDraftDoesNotFallThrough() throws {
    try Self.make { c in
      c.passMinutes(5)
      #expect(c.look() == [Self.hold])
      #expect(c.fellThrough().isEmpty)
    }
  }

  @Test func aChangedPaneStartsTheThirtyMinutesAgain() throws {
    try Self.make { c in
      c.passMinutes(25)
      #expect(c.look() == [Self.hold])
      try c.show(try SuggestionScreen.draft().replacingOccurrences(of: "check the end-of-turn hook now", with: "a different sentence"))
      #expect(c.look() == [Self.hold], "a new pane content is a new hold")
      c.passMinutes(10)
      #expect(c.look() == [Self.hold], "35 minutes since the first look, 10 since the change")
      #expect(c.fellThrough().isEmpty)
    }
  }

  @Test func aSetTurnStartedAtNeverFallsThrough() throws {
    try Self.make { c in
      c.passMinutes(31)
      #expect(!c.quiet { c.m.rt["trip"]?.entry.turn_started_at = ISOTime.string(Date().timeIntervalSince1970) }, "a turn is on")
      #expect(c.fellThrough().isEmpty)
    }
  }

  @Test func aPaneAskingTheOwnerNeverFallsThrough() throws {
    try Self.make { c in
      c.passMinutes(31)
      #expect(!c.quiet { c.m.rt["trip"]?.needsYouPrompt = "Trust this folder?" }, "a question is waiting for the owner")
      #expect(c.fellThrough().isEmpty)
    }
  }

  /// A client's last key, `minutesAgo` before now on the wall clock (the one `updateQuiet` judges a key by; the awake clock is only the hold's age).
  func typed(_ c: Case, minutesAgo: Double) throws {
    let t = Date().timeIntervalSince1970 - minutesAgo * 60
    try "\(t) \(WorkerSpec.tmuxName("trip"))\n".write(toFile: c.r.root + "/clients", atomically: true, encoding: .utf8)
  }

  @Test func aKeyInAnAttachedClientWithinThirtyMinutesNeverFallsThrough() throws {
    try Self.make { c in
      c.passMinutes(31)
      try typed(c, minutesAgo: 10)  // outside the 2-minute keys window, inside the 30: only the stale rule keeps the hold
      #expect(c.look() == [Self.hold], "someone typed ten minutes ago")
      try typed(c, minutesAgo: 2)
      #expect(c.look() == [Self.hold], "someone typed two minutes ago")
      #expect(c.fellThrough().isEmpty)
      // the same client, its last key long ago: nothing holds it any more
      try typed(c, minutesAgo: 40)
      #expect(c.look().isEmpty, "an old key is not a hold")
      #expect(c.fellThrough().count == 1)
    }
  }

  // MARK: a pane that cannot be read is never a hold that goes stale

  @Test func aPaneTableThatFailsForTheBusyReadNeverFallsThrough() throws {
    try Self.make { c in
      c.passMinutes(31)
      let flag = c.r.root + "/listfailonce"
      // one failed list-panes, the busy read's own (the later reads of the same look work): inside one turn of the queue, so no tick takes it
      let quiet = c.m.queue.sync { () -> Bool in
        FileManager.default.createFile(atPath: flag, contents: nil)
        return c.m.updateQuiet("trip", staleAfter: Self.limit)
      }
      #expect(FileManager.default.fileExists(atPath: flag + ".used"), "control: the busy read's list-panes was the one that failed")
      #expect(!quiet, "list-panes failed: the pane cannot be read")
      #expect(c.fellThrough().isEmpty)
    }
  }

  @Test func aPaneWhosePidIsNotTheSessionsNeverFallsThrough() throws {
    try Self.make { c in
      c.passMinutes(31)
      let quiet = c.m.queue.sync { () -> Bool in  // within one turn of the queue: a tick would take a changed pid for a gone pane
        let was = c.m.rt["trip"]?.pgid ?? 0
        c.m.rt["trip"]?.pgid = was + 1
        defer { c.m.rt["trip"]?.pgid = was }
        return c.m.updateQuiet("trip", staleAfter: Self.limit)
      }
      #expect(!quiet, "the table's pid is not the one this session owns")
      #expect(c.fellThrough().isEmpty)
    }
  }

  @Test func aPaneWithNoOutputTimeNeverFallsThrough() throws {
    try Self.make { c in
      c.passMinutes(31)
      FileManager.default.createFile(atPath: c.r.root + "/noactivity", contents: nil)
      #expect(c.look() == [Self.hold], "no output time to judge")
      #expect(c.fellThrough().isEmpty)
    }
  }

  @Test func aPlainBusyReadOnAnUnchangedPaneStillFallsThrough() throws {
    try Self.make { c in
      try c.show(try SuggestionScreen.escaped())  // no draft now: the grey suggestion
      #expect(c.r.wait(10) { c.m.queue.sync { c.m.rt["trip"]?.draftSince == nil } }, "the draft is gone")
      // output "just now" for the length of one look only (inside one turn of the queue): left on, the manager's own tick would take the
      // session for a busy one, and this look is about a live session whose pane read busy
      let flag = c.r.root + "/freshactivity"
      let quietLook = { () -> Bool in
        c.m.queue.sync {
          FileManager.default.createFile(atPath: flag, contents: nil)
          defer { try? FileManager.default.removeItem(atPath: flag) }
          return c.m.updateQuiet("trip", staleAfter: Self.limit)
        }
      }
      #expect(!quietLook(), "output just now: busy")
      c.passMinutes(31)
      // the manager's own tick read the pane's real output time since: it must have seen the session quiet again before the next look
      #expect(c.r.wait(10) { c.m.queue.sync { c.m.rt["trip"]?.entry.state == "live" } }, "\(c.r.why("trip"))")
      #expect(quietLook(), "a busy read on a pane that no longer changes goes stale")
      #expect((c.fellThrough().first ?? "").contains("why=busy"), "\(c.fellThrough())")
    }
  }
}
