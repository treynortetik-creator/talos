import Foundation
import Testing
import TalosTestSupport

@testable import TalosDesktopCore
@testable import TalosSupervisor

/// The background helper's runner with a FAKE launchctl and a fake talos-app: nothing here reaches the real launchctl or the real
/// com.talos.supervise / com.talos.fleet-supervise agents.
@Suite("Background helper runner")
struct SuperviseAgentRunnerTests {
  final class Calls: @unchecked Sendable {
    private let lock = NSLock()
    private var all: [[String]] = []
    var env: [String: String]?
    func add(_ a: [String], _ e: [String: String]?) { lock.withLock { all.append(a); env = e } }
    var list: [[String]] { lock.withLock { all } }
  }
  private func result(_ status: Int32, out: String = "", err: String = "", timedOut: Bool = false) -> RunResult {
    RunResult(status: status, stdout: Data(out.utf8), stderr: Data(err.utf8), timedOut: timedOut)
  }
  private func tempHome() throws -> String {
    let h = TestTemp.base + "talos-ai-\(UUID().uuidString)"
    return h
  }

  @Test("install runs `talos-app supervise launchd install --app` with the app's home, and without the agent-session markers")
  func install() {
    let calls = Calls()
    let run: SuperviseAgentRunner.Run = { argv, env, _ in calls.add(argv, env); return result(0, out: "installed") }
    let out = SuperviseAgentRunner.run(
      arguments: SuperviseAgent.installArguments, command: ["/home/alex/bin/talos-app"],
      env: ["PATH": "/usr/bin", "TALOS_APP_HOME": "/elsewhere", "CLAUDECODE": "1"], home: "/home/alex/app-home", via: run)
    #expect(out == SuperviseAgentRunner.Outcome(ok: true, note: "installed"))
    #expect(calls.list == [["/home/alex/bin/talos-app", "supervise", "launchd", "install", "--app"]])
    #expect(calls.env?["TALOS_APP_HOME"] == "/home/alex/app-home")
    #expect(calls.env?["CLAUDECODE"] == nil)
  }

  @Test("a failing or timed-out install is reported in a few words, never thrown")
  func failure() {
    let bad: SuperviseAgentRunner.Run = { _, _, _ in result(1, err: "launchctl bootstrap failed (exit 5)") }
    let o = SuperviseAgentRunner.run(arguments: SuperviseAgent.installArguments, command: ["talos-app"], env: [:], home: "/h", via: bad)
    #expect(!o.ok)
    #expect(o.note.contains("bootstrap failed"))
    let slow: SuperviseAgentRunner.Run = { _, _, _ in result(15, timedOut: true) }
    #expect(SuperviseAgentRunner.run(arguments: SuperviseAgent.offArguments, command: ["talos-app"], env: [:], home: "/h", via: slow).note == "timed out")
  }

  @Test("supervisor.json: a claude_path the owner set by hand survives an agent_dir correction and an unchanged pass, on disk")
  func handSetClaudePathOnDisk() throws {
    let home = try tempHome()
    defer { try? FileManager.default.removeItem(atPath: home) }
    let path = home + "/supervisor.json"
    try FileManager.default.createDirectory(atPath: home, withIntermediateDirectories: true)
    try Data(#"{"agent_dir":"/home/alex/old","claude_path":"/opt/claude/bin/claude"}"#.utf8).write(to: URL(fileURLWithPath: path))
    for _ in 0..<2 {
      #expect(SuperviseAgentRunner.ensureSettings(home: home, agentDir: "/home/alex/talos-agent", userHome: "/home/alex").ok)
      let o = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as? [String: Any])
      #expect(o["agent_dir"] as? String == "/home/alex/talos-agent")
      #expect(o["claude_path"] as? String == "/opt/claude/bin/claude")
    }
  }

  @Test("a supervisor.json that is not JSON is reported and left as it was")
  func notJson() throws {
    let home = try tempHome()
    defer { try? FileManager.default.removeItem(atPath: home) }
    try FileManager.default.createDirectory(atPath: home, withIntermediateDirectories: true)
    try Data("oops".utf8).write(to: URL(fileURLWithPath: home + "/supervisor.json"))
    let o = SuperviseAgentRunner.ensureSettings(home: home, agentDir: "/home/alex/a", userHome: "/home/alex")
    #expect(!o.ok)
    #expect(try String(contentsOfFile: home + "/supervisor.json", encoding: .utf8) == "oops")
  }

  @Test("the SDK branch of the update's restart: nothing when the bridge runs the release, one kick otherwise, one failure line")
  func restartForUpdate() {
    let calls = Calls()
    let good = SdkHelperRestarter(uid: 501, via: { argv, e, _ in calls.add(argv, e); return result(0) })
    var failures = 0
    good.restartForUpdate(commit: "c1", bridgeOnOlderCode: false) { failures += 1 }
    #expect(calls.list.isEmpty, "the bridge already runs the release: the helper is left alone")
    good.restartForUpdate(commit: "c1", bridgeOnOlderCode: true) { failures += 1 }
    good.restartForUpdate(commit: "c1", bridgeOnOlderCode: true) { failures += 1 }
    #expect(calls.list == [["/bin/launchctl", "kickstart", "-k", "gui/501/com.talos.supervise"]], "kicked once")
    #expect(failures == 0)
    let bad = SdkHelperRestarter(uid: 501, via: { _, _, _ in result(1, err: "no") })
    for _ in 0..<3 { bad.restartForUpdate(commit: "c1", bridgeOnOlderCode: true) { failures += 1 } }
    #expect(failures == 1, "a failed restart is reported once, however many looks follow")
    // the rollback's restart goes through the same restarter
    #expect(bad.restart(for: "old-head") == .refused)
  }

  final class Uptime: @unchecked Sendable {
    private let lock = NSLock()
    private var t = 100.0
    var now: Double { lock.withLock { t } }
    func pass(_ s: Double) { lock.withLock { t += s } }
  }

  @Test("while the launch's install moves the job, the update's restart waits: no kickstart, no failure line; afterwards one kick (#2428)")
  func restartWaitsForTheInstall() {
    let calls = Calls()
    let hold = HelperInstallHold()
    hold.begin()
    // the job is booted out until the install has bootstrapped it again: launchctl refuses a kickstart of it
    let restarter = SdkHelperRestarter(uid: 501, via: { argv, e, _ in
      calls.add(argv, e)
      return hold.holds ? result(113, err: "Could not find service") : result(0)
    })
    restarter.installing = { hold.holds }
    var failures = 0
    restarter.restartForUpdate(commit: "c1", bridgeOnOlderCode: true) { failures += 1 }
    #expect(restarter.restart(for: "c1") == .notYet, "the catch-up and the rollback ask again at their next look")
    #expect(calls.list.isEmpty)
    #expect(failures == 0, "nothing says the update is being undone")
    hold.end()
    restarter.restartForUpdate(commit: "c1", bridgeOnOlderCode: true) { failures += 1 }
    #expect(calls.list == [["/bin/launchctl", "kickstart", "-k", "gui/501/com.talos.supervise"]], "nothing was remembered from the wait")
    #expect(failures == 0)
  }

}
