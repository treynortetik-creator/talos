import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// #303: "Main is up" on the SDK is the SDK host's own word (the bridge's live file), read by the real supervisor's tick and shown in its status;
/// the setup's first-start check reads it. Temp homes only.
@Suite("Main is up on the SDK (real supervisor)", .serialized)
struct SdkMainUpTests {
  private func rig(runtime: String) throws -> Rig {
    let r = try Rig(.direct, scenario: "idle.sh") { $0.args = ["--dangerously-skip-permissions"] }
    r.tuneOptions = { o in
      o.readsMainRuntime = true
      o.readsSdkLive = true
    }
    r.makeSupervisor()
    let url = URL(fileURLWithPath: r.configPath)
    var o = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    o["main"] = ["runtime": runtime]
    try JSONSerialization.data(withJSONObject: o).write(to: url)
    return r
  }

  /// The three forms the bridge's writer leaves (apps/bridge/src/supervisor/main-sdk.ts): the claim (the bridge's own pid, nothing else), the spawn
  /// (`session` added), and the running form (`epoch` and `busy` added once init and the account check passed). Only the last is "Main is up".
  enum Form { case claim, spawned, running }
  private func writeLive(_ r: Rig, pid: Int32, _ form: Form = .running) throws {
    try FileManager.default.createDirectory(atPath: r.talosHome + "/run", withIntermediateDirectories: true)
    let at = Int64(r.clock.wallMs())
    let json: String
    switch form {
    case .claim: json = #"{"pid":\#(pid),"at":\#(at)}"#
    case .spawned: json = #"{"pid":\#(pid),"at":\#(at),"session":"s-1"}"#
    case .running: json = #"{"pid":\#(pid),"at":\#(at),"session":"s-1","epoch":"e-1","busy":false}"#
    }
    try Data(json.utf8).write(to: URL(fileURLWithPath: r.talosHome + "/" + MainSdkLive.file))
  }

  private func look(_ r: Rig) { r.clock.advance(1); r.sup.tickNow(); r.sup.drain() }

  @Test func theStatusSaysMainIsUpOnlyWhileTheHostsLiveFileHolds() throws {
    let r = try rig(runtime: "sdk")
    defer { r.teardown() }
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk })
    look(r)
    #expect(!r.sup.status.sdkMainUp, "no live file: the host has not said Main is up")
    #expect(FirstStartCheck.state(r.sup.status) != .done)
    try writeLive(r, pid: getpid())
    #expect(r.wait(10) { look(r); return r.sup.status.sdkMainUp }, "audit: \(r.audit)")
    #expect(FirstStartCheck.state(r.sup.status) == .done, "on the SDK the check reads done once Main is up, with no dev-channel answer")
    try FileManager.default.removeItem(atPath: r.talosHome + "/" + MainSdkLive.file)
    #expect(r.wait(10) { look(r); return !r.sup.status.sdkMainUp }, "the file is gone: Main is not up any more")
    #expect(FirstStartCheck.state(r.sup.status) != .done)
  }

  @Test func aClaimOrASpawnWithoutAnEpochIsNotUpAndTheRunningFormIs() throws {
    let r = try rig(runtime: "sdk")
    defer { r.teardown() }
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk })
    try writeLive(r, pid: getpid(), .claim)
    for _ in 0..<5 { look(r); usleep(30_000) }
    #expect(!r.sup.status.sdkMainUp, "the claim holds the bridge's own live pid: not the child")
    #expect(FirstStartCheck.state(r.sup.status) != .done)
    try writeLive(r, pid: getpid(), .spawned)
    for _ in 0..<5 { look(r); usleep(30_000) }
    #expect(!r.sup.status.sdkMainUp, "spawned but not past init and the account check")
    try writeLive(r, pid: getpid(), .running)
    #expect(r.wait(10) { look(r); return r.sup.status.sdkMainUp })
  }

  @Test func aDetachedSupervisorDoesNotKeepAStaleUp() throws {
    let r = try rig(runtime: "sdk")
    defer { r.teardown() }
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk })
    try writeLive(r, pid: getpid())
    #expect(r.wait(10) { look(r); return r.sup.status.sdkMainUp })
    r.sup.detach()
    look(r)
    #expect(!r.sup.status.sdkMainUp, "a supervisor that let go of Main knows nothing of the host: no stale up")
  }

  @Test func onTheSdkTheWaitingWordsAreTheBridgesNotTheStartYourAgentOnes() throws {
    let r = try rig(runtime: "sdk")
    defer { r.teardown() }
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk })
    look(r)
    let s = FirstStartCheck.state(r.sup.status)
    #expect(s != .notStarted, "idle on the SDK is not 'not started': nothing is for the owner to start")
    #expect(!s.message.contains("menu bar") && OnboardingCopy.forbiddenWords(in: s.message).filter { $0 != "bridge" }.isEmpty, "\(s.message)")
  }

  @Test func aTerminalMainIsNeverReportedUpByTheSdkFile() throws {
    let r = try rig(runtime: "cli")
    defer { r.teardown() }
    try writeLive(r, pid: getpid())
    r.start()
    for _ in 0..<5 { look(r); usleep(50_000) }
    #expect(!r.sup.status.sdkMainUp, "a live file under a terminal runtime is a start waiting on the SDK host, not an SDK Main")
  }

  @Test func theTerminalRuntimeKeepsItsFirstStartStates() throws {
    let r = try rig(runtime: "cli")
    defer { r.teardown() }
    #expect(FirstStartCheck.state(r.sup.status) == .notStarted)
    #expect(FirstStartCheck.state(phase: .running, needsYou: nil, bridgeLive: true) == .done)
    #expect(FirstStartCheck.state(phase: .running, needsYou: nil, bridgeLive: false) == .waitingForBridge)
  }
}
