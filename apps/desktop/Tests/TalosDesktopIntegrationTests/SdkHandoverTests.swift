import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

/// A private tmux and fake worker stand in for the pane. Only files stand in for the SDK runner.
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
    let box = r.root + "/show-box"
    r.env["FAKE_RV_BOX_FILE"] = box
    r.env["FAKE_RV_ECHO_BOX"] = "1"
    r.makeManager()
    try r.wake("trip")
    try #require(ticks(r, 20) { r.up("trip") }, "\(r.why("trip"))")
    try "".write(toFile: box, atomically: true, encoding: .utf8)
    try #require(ticks(r, 20) {
      r.state("trip") == "live" && r.entry("trip")?.pointer_owed_until == nil && r.typedLines.count == 1
    }, "\(r.why("trip"))")
    return try #require(r.entry("trip")?.session_id)
  }

  private func paneGone(_ r: WorkerRig) -> Bool { !r.tmuxCmd(["has-session", "-t", "=t-trip"]).ok }

  @Test func aLivePaneGoesToTheRunnerAtIdleWithItsIdAndTheEntryGoesLast() throws {
    let r = try WorkerRig(scenario: "review-worker.sh")
    defer { r.teardown() }
    let sid = try liveTrip(r)
    r.ownerTypes("draft")
    try #require(r.wait(5) { r.screen().contains("draft") })
    try config(r, trip: ",\"runtime\":\"sdk\",\"session_opts\":{\"cwd\":\"\(r.root)/home/elsewhere\"}")
    try #require(ticks(r, 5) { r.state("trip") == "live" && r.screen().contains("draft") })
    let pid = try #require(r.entry("trip")?.pane_pid)
    r.mgr.procArgv = { _ in nil }
    r.mgr.procTable = { [.init(pid: pid, ppid: 1, name: "claude"), .init(pid: pid + 1, ppid: pid, name: "bash")] }
    r.ownerBackspaces(5)
    try #require(ticks(r, 5) { r.state("trip") == "live" && !r.screen().contains("draft") })
    #expect(r.fileOnDisk?.supervisor.takes_switching_messages == true)
    try r.wake("trip")
    try #require(ticks(r, 20) { r.typedLines.count == 2 }, "the new message was not typed: \(r.typedLines)")
    try r.wake("trip", action: "restart")
    r.ticksPass(6)
    #expect(FileManager.default.fileExists(atPath: r.talosHome + "/workers/trip/wake"), "a Restart is the runner's")
    WorkerRig.noBackgroundLook(r.mgr)
    #expect(ticks(r, 30) { r.entry("trip") == nil }, "never handed over: \(r.why("trip"))")
    let h = try #require(SdkHandoff.peek(talosHome: r.talosHome, thread: "trip"), "no session-handoff")
    #expect(h == .init(sessionId: sid, owed: false, folder: r.agentDir))
    #expect(paneGone(r), "a pane still runs beside the runner's session")
    #expect(r.wait(3) { r.fileOnDisk.map { $0.threads["trip"] == nil } ?? false }, "still in workers.json")
    #expect(r.liveCount("trip") == 1, "no second start")
  }

  @Test func withoutATerminalAPaneFromBeforeARestartIsHandedOver() throws {
    let r = try WorkerRig()
    defer { r.teardown() }
    try config(r, trip: ",\"runtime\":\"sdk\"")
    try #"{"v":1,"supervisor":{"pid":1,"heartbeat_at":""},"threads":{"trip":{"state":"live","session_id":"6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41","tmux":"t-trip","pane_pid":99999,"cwd":"/w","restarts":[]}}}"#.write(toFile: r.talosHome + "/workers.json", atomically: true, encoding: .utf8)
    try r.wake("trip")
    r.mgr.tune { $0.tmux = "" }
    r.mgr.tickOnce()
    #expect(SdkHandoff.peek(talosHome: r.talosHome, thread: "trip")?.sessionId == "6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41" && r.fileOnDisk?.supervisor.sdk_only == true)
  }

  @Test func aRegistryThatCannotBeReadHoldsEveryStart() throws {
    let r = try WorkerRig(scenario: "review-worker.sh")
    defer { r.teardown() }
    try "{".write(toFile: SdkHandoff.workersPath(talosHome: r.talosHome), atomically: true, encoding: .utf8)
    try r.wake("trip")
    r.ticksPass(6)
    #expect(r.starts.isEmpty && (r.entry("trip")?.pane_pid ?? 0) <= 0, "a pane started: \(r.starts)")
  }

  private func switchFile(_ r: WorkerRig, _ on: Bool) throws {
    try "{\"v\":1,\"sdk_default\":\(on)}".write(toFile: r.desktopJson, atomically: true, encoding: .utf8)
  }

  @Test func theWayBackWaitsForTheRunnersRegistryAndThenStartsOnePaneWithTheOwedMessage() throws {
    let r = try WorkerRig(scenario: "review-worker.sh")
    defer { r.teardown() }
    let sid = try liveTrip(r)
    try switchFile(r, true)
    #expect(ticks(r, 30) { r.entry("trip") == nil }, "never handed over: \(r.why("trip"))")
    #expect(paneGone(r))
    let startsBefore = r.starts.count
    let typedBefore = r.typedLines.count
    // the switch goes off; the runner has written its hand-over (a message is owed) but its registry still lists the thread
    try switchFile(r, false)
    try registry(r, ["trip"])
    #expect(SdkHandoff.give(talosHome: r.talosHome, thread: "trip", sessionId: sid, owed: true, folder: r.agentDir))
    r.ticksPass(10)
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
}
