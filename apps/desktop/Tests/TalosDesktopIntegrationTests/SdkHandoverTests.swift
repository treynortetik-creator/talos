import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

/// The Mac's side of the pane/SDK hand-over (WorkerSdkHandover.swift), against the contract in the bridge's switch.ts: a live pane thread goes
/// to the runner at idle (the pane ends after its turn, `session-handoff` is written, then the entry goes), and back (the runner's
/// hand-over is taken once it has let go, and the pane resumes the same id). Never two processes on one session, never a wake taken that is the
/// runner's. Real private tmux (`talos-test-...`, never `-L talos`) and the fake claude; no runner and no bridge here, only its files.
@Suite("The pane and SDK hand-over", .serialized, .enabled(if: Rig.hasTmux))
struct SdkHandoverTests {
  private func ticks(_ r: WorkerRig, _ timeout: Double, _ cond: () -> Bool) -> Bool {
    r.wait(timeout) {
      r.mgr.tickOnce()
      return cond()
    }
  }

  private func config(_ r: WorkerRig, trip: String) throws {
    try """
    {"default_thread":"general","dedicated":{"enabled":true,"max_live":3},"threads":[{"id":"general","kind":"fixed"},\
    {"id":"trip","name":"trip","kind":"fixed","session":"dedicated"\(trip)}]}
    """.write(toFile: r.talosHome + "/config.json", atomically: true, encoding: .utf8)
  }

  private func registry(_ r: WorkerRig, _ threads: [String]) throws {
    let body = threads.map { "\"\($0)\":{\"state\":\"live\"}" }.joined(separator: ",")
    try "{\"v\":1,\"threads\":{\(body)}}".write(toFile: SdkHandoff.workersPath(talosHome: r.talosHome), atomically: true, encoding: .utf8)
  }

  private func liveTrip(_ r: WorkerRig) throws -> String {
    try r.wake("trip")
    #expect(ticks(r, 20) { r.up("trip") }, "\(r.why("trip"))")
    return try #require(r.entry("trip")?.session_id)
  }

  private func paneGone(_ r: WorkerRig) -> Bool { !r.tmuxCmd(["has-session", "-t", "=t-trip"]).ok }

  @Test func aLivePaneGoesToTheRunnerAtIdleWithItsIdAndTheEntryGoesLast() throws {
    let r = try WorkerRig(scenario: "review-worker.sh")
    defer { r.teardown() }
    // The worker can report ready before its input box is on screen.
    let box = r.root + "/show-box"
    r.env["FAKE_RV_BOX_FILE"] = box
    r.makeManager()
    let sid = try liveTrip(r)
    try "".write(toFile: box, atomically: true, encoding: .utf8)
    try #require(ticks(r, 20) {
      guard let trip = r.entry("trip") else { return false }
      return trip.state == "live" && trip.pointer_owed_until == nil && r.typedLines.count == 1
    }, "pane never settled its wake: \(r.why("trip"))")
    try config(r, trip: ",\"runtime\":\"sdk\"")
    #expect(ticks(r, 30) { r.entry("trip") == nil }, "never handed over: \(r.why("trip"))")
    let h = try #require(SdkHandoff.peek(talosHome: r.talosHome, thread: "trip"), "no session-handoff")
    #expect(h.sessionId == sid, "one conversation id")
    #expect(!h.owed)
    #expect(paneGone(r), "a pane still runs beside the runner's session")
    #expect(r.wait(3) { r.fileOnDisk.map { $0.threads["trip"] == nil } ?? false }, "still in workers.json")
    #expect(r.liveCount("trip") == 1, "no second start")
  }

  @Test func theHandoverNeverEndsATurnItWaitsForIt() throws {
    let r = try WorkerRig(scenario: "review-worker.sh")
    defer { r.teardown() }
    _ = try liveTrip(r)
    try config(r, trip: ",\"runtime\":\"sdk\"")
    // the handoff file never appears while the pane is up
    var sawFileWithPane = false
    for _ in 0..<10 {
      r.mgr.tickOnce()
      if SdkHandoff.peek(talosHome: r.talosHome, thread: "trip") != nil && !paneGone(r) { sawFileWithPane = true }
      usleep(100_000)
    }
    #expect(!sawFileWithPane, "the hand-over was written while the pane still ran")
  }

  @Test func aWakeForTheRunnersThreadIsLeftWhereItIsAndNothingStarts() throws {
    let r = try WorkerRig(scenario: "review-worker.sh")
    defer { r.teardown() }
    try config(r, trip: ",\"runtime\":\"sdk\"")
    try r.wake("trip")
    for _ in 0..<5 { r.mgr.tickOnce() }
    #expect(FileManager.default.fileExists(atPath: r.talosHome + "/workers/trip/wake"), "the app took the runner's wake")
    #expect(r.starts.isEmpty)
    #expect(r.entry("trip") == nil)
  }

  @Test(.disabled("quarantined 2026-12-13: the owed message was not typed within 30 s under release-run load; FOLLOWUPS Q-SHW"))
  func whatTheRunnerLeavesBecomesThePanesAndAMessageOwedStartsItResumingTheSameId() throws {
    let r = try WorkerRig(scenario: "review-worker.sh")
    defer { r.teardown() }
    let sid = "0b6f6e0e-1c4e-4a39-9d7a-3f2f0c1d9a11"
    try #require(SdkHandoff.give(talosHome: r.talosHome, thread: "trip", sessionId: sid, owed: true) ? true : nil)
    #expect(ticks(r, 40) { r.up("trip") }, "never started: \(r.why("trip"))")
    #expect(r.starts.last?.contains("--resume \(sid)") == true || r.starts.last?.contains(sid) == true, "\(r.starts)")
    #expect(r.entry("trip")?.session_id == sid)
    #expect(SdkHandoff.peek(talosHome: r.talosHome, thread: "trip") == nil, "whoever takes it removes it")
    #expect(r.wait(30) { r.typedLines.count == 1 }, "the owed message was not typed once: \(r.typedLines)")
  }

  @Test func nothingIsTakenOrStartedWhileTheRunnerStillListsTheThread() throws {
    let r = try WorkerRig(scenario: "review-worker.sh")
    defer { r.teardown() }
    let sid = "0b6f6e0e-1c4e-4a39-9d7a-3f2f0c1d9a11"
    try registry(r, ["trip"])
    #expect(SdkHandoff.give(talosHome: r.talosHome, thread: "trip", sessionId: sid, owed: false))
    try r.wake("trip")  // a message for the thread during the switch
    for _ in 0..<8 {
      r.mgr.tickOnce()
      usleep(100_000)
    }
    #expect(r.starts.isEmpty, "a pane started while the runner still held the thread: \(r.starts)")
    #expect(SdkHandoff.peek(talosHome: r.talosHome, thread: "trip") != nil, "taken before the runner let go")
    // the runner lets go (its entry is deleted after it left the file): the held start goes ahead, on the runner's id
    try registry(r, [])
    #expect(ticks(r, 40) { r.up("trip") }, "never started: \(r.why("trip"))")
    #expect(r.entry("trip")?.session_id == sid)
    #expect(r.starts.count == 1)
  }

  @Test func aRegistryThatCannotBeReadHoldsEveryStart() throws {
    let r = try WorkerRig(scenario: "review-worker.sh")
    defer { r.teardown() }
    try "{".write(toFile: SdkHandoff.workersPath(talosHome: r.talosHome), atomically: true, encoding: .utf8)
    try r.wake("trip")
    for _ in 0..<6 {
      r.mgr.tickOnce()
      usleep(100_000)
    }
    #expect(r.starts.isEmpty)
  }

  // MARK: the sdk_default switch (desktop.json), the Mac's twin of the bridge's rule

  private func switchFile(_ r: WorkerRig, _ on: Bool) throws {
    try "{\"v\":1,\"sdk_default\":\(on)}".write(toFile: r.desktopJson, atomically: true, encoding: .utf8)
  }

  @Test func turningTheSwitchOnHandsAnIdlePaneOverAndTurningItOffTakesItBackOnTheSameId() throws {
    let r = try WorkerRig(scenario: "review-worker.sh")
    defer { r.teardown() }
    let sid = try liveTrip(r)  // no `runtime` on the thread, switch off: a pane
    try switchFile(r, true)
    #expect(ticks(r, 30) { r.entry("trip") == nil }, "never handed over: \(r.why("trip"))")
    #expect(SdkHandoff.peek(talosHome: r.talosHome, thread: "trip")?.sessionId == sid, "one conversation id")
    #expect(paneGone(r), "a pane still runs beside the runner's session")
    // the runner's side of the way back: it lets go, the file is its hand-over; the switch is off again
    try switchFile(r, false)
    #expect(SdkHandoff.give(talosHome: r.talosHome, thread: "trip", sessionId: sid, owed: true))
    try r.wake("trip")
    #expect(ticks(r, 40) { r.up("trip") }, "never started: \(r.why("trip"))")
    #expect(r.entry("trip")?.session_id == sid, "the same conversation")
    #expect(r.starts.count == 2, "one start before the hand-over and one after, no double start: \(r.starts)")
  }

  /// R1-5: the way back with the runner's registry still holding the thread: the switch is off and its hand-over is waiting, but no pane starts
  /// until the registry lets go; then exactly one start on the same id, the owed message typed once, and nobody woke the thread by hand.
  @Test func theWayBackWaitsForTheRunnersRegistryAndThenStartsOnePaneWithTheOwedMessage() throws {
    let r = try WorkerRig(scenario: "review-worker.sh")
    defer { r.teardown() }
    // The worker can report ready before its input box is on screen.
    let box = r.root + "/show-box"
    r.env["FAKE_RV_BOX_FILE"] = box
    r.makeManager()
    let sid = try liveTrip(r)
    try "".write(toFile: box, atomically: true, encoding: .utf8)
    // Let the first wake settle, so the typed-line count below is the first wake's and not a late one.
    try #require(ticks(r, 20) {
      guard let trip = r.entry("trip") else { return false }
      return trip.state == "live" && trip.pointer_owed_until == nil && r.typedLines.count == 1
    }, "pane never settled its wake: \(r.why("trip"))")
    try switchFile(r, true)
    #expect(ticks(r, 30) { r.entry("trip") == nil }, "never handed over: \(r.why("trip"))")
    #expect(paneGone(r))
    let startsBefore = r.starts.count
    let typedBefore = r.typedLines.count
    // the switch goes off; the runner has written its hand-over (a message is owed) but its registry still lists the thread
    try switchFile(r, false)
    try registry(r, ["trip"])
    #expect(SdkHandoff.give(talosHome: r.talosHome, thread: "trip", sessionId: sid, owed: true))
    for _ in 0..<10 {
      r.mgr.tickOnce()
      usleep(100_000)
    }
    #expect(r.starts.count == startsBefore, "a pane started while the runner still held the thread: \(r.starts)")
    #expect(!r.up("trip"))
    #expect(SdkHandoff.peek(talosHome: r.talosHome, thread: "trip")?.sessionId == sid, "the hand-over waits, untaken")
    // the runner lets go; no wake from anyone
    try registry(r, [])
    #expect(ticks(r, 40) { r.up("trip") }, "never started: \(r.why("trip"))")
    #expect(r.starts.count == startsBefore + 1, "exactly one start: \(r.starts)")
    #expect(r.starts.last?.contains(sid) == true, "the same conversation id: \(r.starts)")
    #expect(r.entry("trip")?.session_id == sid)
    #expect(ticks(r, 10) { r.typedLines.count == typedBefore + 1 }, "the owed message was not typed once: \(r.typedLines)")
    for _ in 0..<5 { r.mgr.tickOnce() }
    #expect(r.starts.count == startsBefore + 1 && r.typedLines.count == typedBefore + 1, "no second start or second line: \(r.starts) \(r.typedLines)")
  }

  @Test func withTheSwitchOnAThreadWithNoRuntimeIsNeverStartedAsAPane() throws {
    let r = try WorkerRig(scenario: "review-worker.sh")
    defer { r.teardown() }
    try switchFile(r, true)
    try r.wake("trip")
    for _ in 0..<5 { r.mgr.tickOnce() }
    #expect(r.starts.isEmpty, "a pane started for a thread the runner has: \(r.starts)")
  }

  @Test func aFleetLeadKeepsItsPaneWithTheSwitchOn() throws {
    let r = try WorkerRig(scenario: "review-worker.sh")
    defer { r.teardown() }
    try """
    {"default_thread":"general","dedicated":{"enabled":true,"max_live":3},"threads":[{"id":"general","kind":"fixed"},\
    {"id":"trip","name":"trip","kind":"fixed","session":"dedicated","session_opts":{"fleet_lead":true}}]}
    """.write(toFile: r.talosHome + "/config.json", atomically: true, encoding: .utf8)
    try switchFile(r, true)
    _ = try liveTrip(r)
    for _ in 0..<5 { r.mgr.tickOnce() }
    #expect(r.up("trip"), "a fleet lead was handed to the runner")
    #expect(r.starts.count == 1)
  }

  @Test func aFleetLeadAndAnExplicitCliThreadKeepTheirPanesWithTheSwitchOn() throws {
    let r = try WorkerRig(scenario: "review-worker.sh")
    defer { r.teardown() }
    try """
    {"default_thread":"general","dedicated":{"enabled":true,"max_live":3},"threads":[{"id":"general","kind":"fixed"},\
    {"id":"trip","name":"trip","kind":"fixed","session":"dedicated","runtime":"cli"}]}
    """.write(toFile: r.talosHome + "/config.json", atomically: true, encoding: .utf8)
    try switchFile(r, true)
    _ = try liveTrip(r)
    for _ in 0..<5 { r.mgr.tickOnce() }
    #expect(r.up("trip"), "the pane was parked for a thread that stays cli")
    #expect(r.starts.count == 1)
  }
}
