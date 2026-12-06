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

  @Test("off asks for `supervise launchd off`")
  func off() {
    let calls = Calls()
    let run: SuperviseAgentRunner.Run = { argv, env, _ in calls.add(argv, env); return result(0) }
    _ = SuperviseAgentRunner.run(arguments: SuperviseAgent.offArguments, command: ["talos-app"], env: [:], home: "/h", via: run)
    #expect(calls.list == [["talos-app", "supervise", "launchd", "off"]])
  }

  @Test("the state asks launchctl print for the helper's own label in the user's domain, and reads running, idle and gone")
  func state() {
    let calls = Calls()
    let running: SuperviseAgentRunner.Run = { argv, env, _ in calls.add(argv, env); return result(0, out: "pid = 99\n") }
    #expect(SuperviseAgentRunner.state(uid: 501, via: running) == .running(pid: 99))
    #expect(calls.list == [["/bin/launchctl", "print", "gui/501/com.talos.supervise"]])
    #expect(SuperviseAgentRunner.state(uid: 501, via: { _, _, _ in result(113) }) == .notLoaded)
    #expect(SuperviseAgentRunner.state(uid: 501, via: { _, _, _ in result(0, out: "state = waiting") }) == .idle)
    #expect(SuperviseAgentRunner.state(uid: 501, via: { _, _, _ in result(0, timedOut: true) }) == .notLoaded)
  }

  @Test("supervisor.json: written (mode 600) when missing, untouched when right, and other fields survive a correction")
  func settingsFile() throws {
    let home = try tempHome()
    defer { try? FileManager.default.removeItem(atPath: home) }
    let path = home + "/supervisor.json"
    #expect(SuperviseAgentRunner.ensureSettings(home: home, agentDir: "/home/alex/talos-agent", userHome: "/home/alex").ok)
    let first = try String(contentsOfFile: path, encoding: .utf8)
    #expect(first.contains("\"agent_dir\" : \"/home/alex/talos-agent\""))
    #expect(first.contains("\"claude_path\" : \"auto\""))
    let mode = try FileManager.default.attributesOfItem(atPath: path)[.posixPermissions] as? Int
    #expect(mode == 0o600)
    // right already: the file is not rewritten (same modification time and bytes)
    let before = try FileManager.default.attributesOfItem(atPath: path)[.modificationDate] as? Date
    Thread.sleep(forTimeInterval: 0.05)
    #expect(SuperviseAgentRunner.ensureSettings(home: home, agentDir: "/home/alex/talos-agent", userHome: "/home/alex").ok)
    #expect(try FileManager.default.attributesOfItem(atPath: path)[.modificationDate] as? Date == before)
    // another folder: corrected, the owner's other field kept
    try Data(#"{"agent_dir":"/home/alex/old","workers":false}"#.utf8).write(to: URL(fileURLWithPath: path))
    #expect(SuperviseAgentRunner.ensureSettings(home: home, agentDir: "/home/alex/talos-agent", userHome: "/home/alex").ok)
    let o = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as? [String: Any])
    #expect(o["agent_dir"] as? String == "/home/alex/talos-agent")
    #expect(o["workers"] as? Bool == false)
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
}
