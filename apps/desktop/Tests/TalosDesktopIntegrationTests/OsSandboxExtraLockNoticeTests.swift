import CryptoKit
import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

@Suite("Main reports the effective lock", .serialized)
struct OsSandboxExtraLockNoticeTests {

  private func mainRig(on: Bool) throws -> Rig {
    let r = try Rig(.direct, scenario: "idle.sh") { c in
      c.args = ["--dangerously-skip-permissions", "--settings", "/home/alex/s.json"]
      c.talosAppCommand = [Rig.fixtures + "/talos-app"]
      c.notifyThread = "general"
    }
    let config: [String: Any] = ["agent": ["name": "Testagent"], "default_thread": "general", "os_sandbox": on]
    try JSONSerialization.data(withJSONObject: config).write(to: URL(fileURLWithPath: r.talosHome + "/config.json"))
    return r
  }

  /// The bridge decides Main's permission card offer from `guards/main-lock.json`: the app says there, at every Main start, when the lock was not applied.
  @Test func mainsOwnSettingsWithTheLockOnWritesTheUnlockedSignalAndALaterStartClearsIt() throws {
    let r = try mainRig(on: true)
    defer { r.teardown() }
    let file = r.talosHome + "/guards/main-lock.json"
    var m: (file: String, bytes: Data)?
    var args = ["--settings", "/home/alex/s.json"]
    #expect(r.sup.mainGuards(&args, env: [:], cwd: r.agentDir, mcp: &m) == nil)
    let said = FileManager.default.contents(atPath: file).flatMap(SettingsJSON.object)
    #expect(said?["applied"] as? Bool == false, "\(String(describing: said))")
    // the switch off at the next start: no stale signal
    try Data(#"{"agent":{"name":"Testagent"},"default_thread":"general","os_sandbox":false}"#.utf8).write(to: URL(fileURLWithPath: r.talosHome + "/config.json"))
    var again = ["--settings", "/home/alex/s.json"]
    #expect(r.sup.mainGuards(&again, env: [:], cwd: r.agentDir, mcp: &m) == nil)
    #expect(!FileManager.default.fileExists(atPath: file))
  }

  static func grants(_ rules: [(String, String, String)]) -> ([[String: String]], [String]) {
    let list = rules.map { ["tool": $0.0, "content": $0.1, "scope": $0.2, "added_at": "2026-01-02T03:04:05Z"] }
    let hashes = rules.map { g -> String in
      let text = #"{"content":"\#(g.1)","scope":"\#(g.2)","tool":"\#(g.0)"}"#
      return SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }
    return (list, hashes)
  }
}

@Suite("A thread session's stored path edit rules with the extra lock", .serialized, .enabled(if: Rig.hasTmux))
struct OsSandboxThreadPathEditTests {
  func rig(on: Bool) throws -> WorkerRig {
    let base = OsSandboxWorkerTests()
    let r = try base.rig(on: on)
    let (list, hashes) = OsSandboxExtraLockNoticeTests.grants([("Edit", "~/**", "trip"), ("Bash", "git status", "trip")])
    let config: [String: Any] = [
      "default_thread": "general", "os_sandbox": on, "dedicated": ["enabled": true, "max_live": 3],
      "threads": [["id": "general", "kind": "fixed"], ["id": "trip", "name": "trip", "kind": "fixed", "session": "dedicated"]],
      "always_allow_tools": list,
    ]
    try JSONSerialization.data(withJSONObject: config).write(to: URL(fileURLWithPath: r.talosHome + "/config.json"))
    try JSONSerialization.data(withJSONObject: ["granted_tools": hashes]).write(to: URL(fileURLWithPath: r.talosHome + "/tripwire.json"))
    return r
  }

  func allow(_ r: WorkerRig) throws -> [String] {
    let d = try #require(FileManager.default.contents(atPath: WorkerSpec.settingsPath(talosHome: r.talosHome, threadId: "trip")))
    let s = try #require(SettingsJSON.object(d))
    return ((s["permissions"] as? [String: Any])?["allow"] as? [String]) ?? []
  }

  @Test func lockOnTheSessionGetsOnlyTheBashRule() throws {
    let r = try rig(on: true)
    defer { r.teardown() }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.state("trip") == "live" }, "\(r.why("trip"))")
    let got = try allow(r)
    #expect(got.contains("Bash(git status)") && !got.contains("Edit(~/**)"), "\(got)")
  }
}
