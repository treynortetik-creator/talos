import CryptoKit
import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// Where the extra lock tells the owner, once per run, that it left stored path edit rules out (Main and a thread session) and that Main's own
/// `--settings` leaves the lock off for Main.
@Suite("Extra lock notices: once per run", .serialized)
struct OsSandboxExtraLockNoticeTests {
  @Test func theOncePerRunClaimIsTrueOnceForALinePerHome() {
    let home = "/home/alex/.talos-" + UUID().uuidString
    #expect(OsSandboxLaunch.firstTold(talosHome: home, line: "a"))
    #expect(!OsSandboxLaunch.firstTold(talosHome: home, line: "a"))
    #expect(OsSandboxLaunch.firstTold(talosHome: home, line: "b"))
    #expect(OsSandboxLaunch.firstTold(talosHome: home + "2", line: "a"))
  }

  private func mainRig(on: Bool, stored: Bool = false) throws -> Rig {
    let r = try Rig(.direct, scenario: "idle.sh") { c in
      c.args = ["--dangerously-skip-permissions", "--settings", "/home/alex/s.json"]
      c.talosAppCommand = [Rig.fixtures + "/talos-app"]
      c.notifyThread = "general"
    }
    var config: [String: Any] = ["agent": ["name": "Testagent"], "default_thread": "general", "os_sandbox": on]
    var tripwire: [String: Any] = [:]
    if stored { (config["always_allow_tools"], tripwire["granted_tools"]) = Self.grants([("Edit", "~/**", "main")]) }
    try JSONSerialization.data(withJSONObject: config).write(to: URL(fileURLWithPath: r.talosHome + "/config.json"))
    try JSONSerialization.data(withJSONObject: tripwire).write(to: URL(fileURLWithPath: r.talosHome + "/tripwire.json"))
    return r
  }

  static func grants(_ rules: [(String, String, String)]) -> ([[String: String]], [String]) {
    let list = rules.map { ["tool": $0.0, "content": $0.1, "scope": $0.2, "added_at": "2026-01-02T03:04:05Z"] }
    let hashes = rules.map { g -> String in
      let text = #"{"content":"\#(g.1)","scope":"\#(g.2)","tool":"\#(g.0)"}"#
      return SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }
    return (list, hashes)
  }

  /// Two launches of Main with the owner's own `--settings` and the lock on: the line reaches the phone exactly once and Main still starts as it did.
  @Test func mainsOwnSettingsLineReachesTheOwnerExactlyOnceAcrossTwoLaunches() throws {
    let r = try mainRig(on: true)
    defer { r.teardown() }
    var m: (file: String, bytes: Data)?
    for _ in 0..<2 {
      var args = ["--settings", "/home/alex/s.json"]
      #expect(r.sup.mainGuards(&args, env: [:], cwd: r.agentDir, mcp: &m) == nil)
      #expect(args.contains("--settings"), "\(args)")
    }
    let line = GuardsSettings.lockNotAppliedToMainLine
    #expect(r.wait(10) { r.posts.contains { $0.contains(line) } }, "\(r.posts)")
    Thread.sleep(forTimeInterval: 1)
    #expect(r.posts.filter { $0.contains(line) }.count == 1, "\(r.posts)")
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

  @Test func lockOffMainsOwnSettingsSaysNothing() throws {
    let r = try mainRig(on: false, stored: true)
    defer { r.teardown() }
    var m: (file: String, bytes: Data)?
    var args = ["--settings", "/home/alex/s.json"]
    #expect(r.sup.mainGuards(&args, env: [:], cwd: r.agentDir, mcp: &m) == nil)
    Thread.sleep(forTimeInterval: 1)
    #expect(!r.posts.contains { $0.contains("extra lock") }, "\(r.posts)")
    #expect(!FileManager.default.fileExists(atPath: r.talosHome + "/guards/main-lock.json"))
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

  @Test func lockOnTheSessionGetsOnlyTheBashRuleAndTheOwnerIsToldOncePerRun() throws {
    let r = try rig(on: true)
    defer { r.teardown() }
    let log = NoticeLog()
    r.trackNotices(log)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.state("trip") == "live" }, "\(r.why("trip"))")
    let got = try allow(r)
    #expect(got.contains("Bash(git status)") && !got.contains("Edit(~/**)"), "\(got)")
    let line = GuardsSettings.pathEditOffLine
    #expect(r.wait(10) { log.all.contains { $0.text == line } }, "\(log.all)")
    try r.wake("trip", action: "fresh", ids: [])
    #expect(r.wait(15) { r.liveCount("trip") == 2 }, "\(r.why("trip"))")
    Thread.sleep(forTimeInterval: 1)
    #expect(log.all.filter { $0.text == line }.count == 1, "\(log.all)")
  }

  /// Main and the threads share one claim: a line Main already told this run is not told again by a thread's start (the notice slot alone would not stop it).
  @Test func aLineMainAlreadyToldIsNotToldAgainByAThread() throws {
    let r = try rig(on: true)
    defer { r.teardown() }
    #expect(OsSandboxLaunch.firstTold(talosHome: r.talosHome, line: GuardsSettings.pathEditOffLine))  // Main said it
    let log = NoticeLog()
    r.trackNotices(log)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.state("trip") == "live" }, "\(r.why("trip"))")
    Thread.sleep(forTimeInterval: 1)
    #expect(!log.all.contains { $0.text == GuardsSettings.pathEditOffLine }, "\(log.all)")
  }

  @Test func lockOffTheSessionKeepsBothAndNothingIsSaid() throws {
    let r = try rig(on: false)
    defer { r.teardown() }
    let log = NoticeLog()
    r.trackNotices(log)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.state("trip") == "live" }, "\(r.why("trip"))")
    let got = try allow(r)
    #expect(got.contains("Edit(~/**)") && got.contains("Bash(git status)"), "\(got)")
    Thread.sleep(forTimeInterval: 1)
    #expect(!log.all.contains { $0.text == GuardsSettings.pathEditOffLine }, "\(log.all)")
  }
}
