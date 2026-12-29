import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// Main's runtime (SupervisorMainRuntime.swift): the real supervisor, a real pty and the fake claude. desktop.json's `main.runtime` decides
/// whether a pane exists; a change applies only at Main's idle.
@Suite("Main's runtime (real pty)", .serialized)
struct MainRuntimeSupervisorTests {
  private func rig(_ runtime: String?, scenario: String = "idle.sh", session: DesktopConfig.Session? = nil, env: [String: String] = [:]) throws -> Rig {
    let r = try Rig(.direct, scenario: scenario, env: env, session: session) { $0.args = ["--dangerously-skip-permissions"] }
    r.tuneOptions = { $0.readsMainRuntime = true }
    if scenario == "idle-stubborn.sh" { r.timings.stopGrace = 10 }  // longer than one `settle` (6 s), or a look could miss the whole stop
    r.makeSupervisor()
    if let runtime { try setRuntime(r, runtime) }
    return r
  }

  /// desktop.json's `main.runtime`, as the owner (or the app's setting) would write it: every other key stays as it is.
  private func setRuntime(_ r: Rig, _ value: Any?) throws {
    let url = URL(fileURLWithPath: r.configPath)
    var o = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    o["main"] = value.map { ["runtime": $0] }
    try JSONSerialization.data(withJSONObject: o).write(to: url)
  }

  private func switchFile(_ r: Rig) -> String? { try? String(contentsOfFile: r.talosHome + "/run/main-sdk-switch", encoding: .utf8) }

  /// The first-hold time (epoch ms) in `run/main-sdk-switch-first`; nil when there is no file or it is not a number. The switch file itself
  /// must stay the bare word `queue`: a bridge that only knows the word (an adopted pane's child) reads nothing else as a hold.
  private func holdFirstMs(_ r: Rig) -> Double? {
    guard switchFile(r) == "queue", let text = try? String(contentsOfFile: r.talosHome + "/run/main-sdk-switch-first", encoding: .utf8) else { return nil }
    return Double(text.trimmingCharacters(in: .whitespacesAndNewlines))
  }

  private func setActivity(_ r: Rig, _ status: String) throws {
    let pid = try #require(r.sup.status.childPid)
    let path = r.agentsDir + "/\(pid).json"
    var o = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as? [String: Any])
    o["status"] = status
    try JSONSerialization.data(withJSONObject: o).write(to: URL(fileURLWithPath: path))
    #expect(r.wait(30) { r.sup.tickNow(); return r.sup.status.agentActivity == status }, "the list says \(status): \(r.sup.status.agentActivity as Any)")
  }

  private func runningFirstStart(_ r: Rig) {
    r.start()
    #expect(r.wait(20) { r.sup.tickNow(); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), audit: \(r.audit)")
    r.sup.useProcessTable { [] }  // the real list holds the fake agent's own `sleep`
  }

  /// Ticks for a moment, the clock past a re-read of the config each time.
  private func settle(_ r: Rig, _ n: Int = 3) {
    for _ in 0..<n {
      r.clock.advance(6)
      r.sup.tickNow()
      usleep(100_000)
    }
    r.sup.drain()
  }

  private func alive(_ pid: Int32) -> Bool { kill(pid, 0) == 0 }

  // MARK: cli to sdk: at idle, quietly

  @Test func aSwitchToTheSdkWaitsForTheTurnThenStopsThePaneQuietly() throws {
    let r = try rig("cli")
    defer { r.teardown() }
    runningFirstStart(r)
    #expect(r.sup.status.mainRuntime == .cli && r.sup.status.mainRuntimeChange == nil)
    let pid = try #require(r.sup.status.childPid)
    try setActivity(r, "busy")
    try setRuntime(r, "sdk")
    settle(r)
    #expect(r.sup.status.mainRuntimeChange == .sdk && r.sup.status.mainRuntime == .cli, "the change is read and waits")
    #expect(holdFirstMs(r) != nil, "Main's inbound is held while it waits for its idle")
    #expect(isRunning(r.phase()) && alive(pid) && r.starts.count == 1, "the turn is not cut: \(r.phase())")

    try setActivity(r, "idle")
    #expect(r.wait(30) { settle(r, 1); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase()), audit: \(r.audit)")
    #expect(switchFile(r) == nil, "the hold is removed once the switch is done")
    #expect(r.wait(10) { !alive(pid) }, "the pane is gone")
    #expect(r.starts.count == 1 && r.sup.status.childPid == nil && r.sup.status.needsYou == nil, "\(r.starts)")
    settle(r)
    #expect(r.starts.count == 1 && r.phase() == .idle, "nothing starts it again: \(r.phase())")
  }

  // MARK: sdk to cli: the same session, resumed

  @Test func aSwitchBackToTheTerminalResumesTheSameSession() throws {
    let dump = TestTemp.base + "/talos-d1-\(UUID().uuidString.prefix(8))"
    defer { for n in 1...2 { try? FileManager.default.removeItem(atPath: "\(dump).\(n)") } }
    let r = try rig("sdk", session: DesktopConfig.Session(id: Rig.sessionId), env: ["FAKE_ARGV_DUMP": dump])
    defer { r.teardown() }
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase())")
    try setRuntime(r, "cli")
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), audit: \(r.audit)")
    #expect(r.sup.status.mainRuntime == .cli && r.sup.status.mainRuntimeChange == nil)
    let argv = ((try? String(contentsOfFile: "\(dump).1", encoding: .utf8)) ?? "").split(separator: "\n").map { String($0.dropFirst().dropLast()) }
    #expect(argv.contains("--resume=" + Rig.sessionId), Comment(rawValue: "the same conversation: \(argv)"))
    #expect(switchFile(r) == nil)
  }

  private func writeLive(_ r: Rig, pid: Int32, at: Double) throws {
    try FileManager.default.createDirectory(atPath: r.talosHome + "/run", withIntermediateDirectories: true)
    try Data(#"{"pid":\#(pid),"at":\#(Int64(at))}"#.utf8).write(to: URL(fileURLWithPath: r.talosHome + "/" + MainSdkLive.file))
  }

  private func liveRig() throws -> Rig {
    let r = try Rig(.direct, scenario: "idle.sh") { $0.args = ["--dangerously-skip-permissions"] }
    r.tuneOptions = { o in
      o.readsMainRuntime = true
      o.readsSdkLive = true
    }
    r.makeSupervisor()
    return r
  }

  @Test func aColdStartOnCliWaitsWhileTheSdkMainRunsAndStartsWhenItStops() throws {
    let r = try liveRig()
    defer { r.teardown() }
    try writeLive(r, pid: getpid(), at: r.clock.wallMs())
    try setRuntime(r, "cli")
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainWaitsOnSdkHost })
    settle(r)
    #expect(r.starts.isEmpty && r.phase() == .idle && r.sup.status.mainWaitsOnSdkHost, "no pane beside a live SDK Main: \(r.starts)")
    try FileManager.default.removeItem(atPath: r.talosHome + "/" + MainSdkLive.file)
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), audit: \(r.audit)")
    #expect(!r.sup.status.mainWaitsOnSdkHost)
  }

  @Test func theSwitchBackWaitsWhileTheLiveFileHoldsAndGoesOnceItIsStale() throws {
    let r = try liveRig()
    defer { r.teardown() }
    try setRuntime(r, "sdk")
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk })
    try writeLive(r, pid: getpid(), at: r.clock.wallMs())
    try setRuntime(r, "cli")
    settle(r)
    #expect(r.starts.isEmpty && r.sup.status.mainRuntimeChange == .cli, "a fresh file with a live pid: the SDK Main still runs: \(r.starts)")
    r.clock.sleep(100)  // nothing rewrote the file: it is stale now, and the app sees it so for the first time
    settle(r, 1)
    #expect(r.starts.isEmpty, "a stale file with a live pid is waited on, not trusted gone: \(r.starts)")
    r.clock.advance(120)  // 120 s of the app's clock with no rewrite: a reused pid
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) }, "\(r.phase()), audit: \(r.audit)")
  }
}
