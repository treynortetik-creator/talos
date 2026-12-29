import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

/// The lead fence, Mac half, through the real seams: a private tmux server (`talos-test-…`, never `-L talos`), the fake claude, a fake
/// HOME with a fake `.claude.json`, and a fake Talos home. The owner's own Claude config, tmux and bridge are never touched.
private let scenario = "review-worker.sh"
private let secret = "ghp_FICTIONAL_SECRET_0123456789"

extension WorkerRig {
  var home: String { root + "/home" }
  func put(_ path: String, _ json: Any) throws {
    try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    try JSONSerialization.data(withJSONObject: json, options: [.sortedKeys]).write(to: URL(fileURLWithPath: path))
  }

  /// The agent folder's `.mcp.json` (talos-app, as the setup writes it), the owner's user scope and a project folder with its own server.
  func fenceWorld(projects: [String] = ["proj-a", "proj-b"]) throws {
    try put(agentDir + "/.mcp.json", ["mcpServers": ["talos-app": ["command": "bun", "args": ["server.ts"], "env": ["KEEP": "yes", "TELEGRAM_BOT_TOKEN": "123:abc"]]]])
    try put(
      home + "/.claude.json",
      ["mcpServers": ["github": ["command": "npx", "args": ["-y", "gh-mcp"], "env": ["GITHUB_TOKEN": secret]], "notes": ["command": "notes-mcp"]]])
    for p in projects { try FileManager.default.createDirectory(atPath: home + "/" + p, withIntermediateDirectories: true) }
    try put(home + "/proj-a/.mcp.json", ["mcpServers": ["local-db": ["command": "db-mcp"]]])
  }

  /// The config with `trip` dedicated and `opts` as its `session_opts` (JSON text).
  func fenceConfig(_ opts: String = "{}") throws {
    try """
    {"default_thread":"general","dedicated":{"enabled":true,"max_live":3},"threads":[{"id":"general","kind":"fixed"},{"id":"trip","name":"Trip","kind":"fixed","session":"dedicated","session_opts":\(opts)}]}
    """.write(toFile: talosHome + "/config.json", atomically: true, encoding: .utf8)
  }

  var argvDump: String { root + "/argv" }
  func argv(_ n: Int) -> [String] {
    (FileManager.default.contents(atPath: argvDump + ".\(n)").flatMap { String(data: $0, encoding: .utf8) } ?? "")
      .split(separator: "\n").map { String($0.dropFirst().dropLast()) }
  }
  var settingsOnDisk: [String: Any] {
    FileManager.default.contents(atPath: talosHome + "/workers/trip/settings.json").flatMap {
      (try? JSONSerialization.jsonObject(with: $0)) as? [String: Any]
    } ?? [:]
  }
}

@Suite("Lead fence: launch", .serialized, .enabled(if: Rig.hasTmux))
struct LeadFenceLaunchTests {
  func rig(_ scenarioName: String = scenario, extra: [String: String] = [:]) throws -> WorkerRig {
    let r = try WorkerRig(scenario: scenarioName, extraEnv: extra)
    r.env["FAKE_ARGV_DUMP"] = r.root + "/argv"
    r.env["FAKE_STATE_DIR"] = r.root + "/fake-state"  // numbers the starts, so the nth start has its own argv dump
    try r.fenceWorld()
    return r
  }

  func notices(_ r: WorkerRig, settle: Double = 1) -> NoticeLog {
    let log = NoticeLog()
    r.manager(busyWindow: 0.5)
    r.trackNotices(log)
    r.mgr.tune { $0.launchChangeSettle = settle }
    return log
  }

  @Test func aListLaunchesStrictWithTheGeneratedFileAndSaysOnceWhatWasNotFound() throws {
    let r = try rig()
    defer { r.teardown() }
    try r.fenceConfig(#"{"mcp_allow":["github","nope"]}"#)
    let log = notices(r)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
    let file = r.talosHome + "/workers/trip/mcp/mcp.json"
    let argv = r.argv(1)
    let i = try #require(argv.firstIndex(of: "--strict-mcp-config"))
    #expect(Array(argv[i...(i + 3)]) == ["--strict-mcp-config", "--mcp-config", file, "--no-chrome"])
    #expect(argv.suffix(2).first == "--session-id")
    var st = stat()
    #expect(lstat(file, &st) == 0 && st.st_mode & 0o777 == 0o600)
    #expect(lstat(r.talosHome + "/workers/trip/mcp", &st) == 0 && st.st_mode & 0o777 == 0o700)
    let servers = (try JSONSerialization.jsonObject(with: try #require(FileManager.default.contents(atPath: file))) as? [String: Any])?["mcpServers"] as? [String: Any]
    #expect(Set(servers?.keys.map { $0 } ?? []) == ["talos-app", "github"])
    #expect(r.lines(r.envLog + ".trip").contains("ENABLE_CLAUDEAI_MCP_SERVERS=false"))
    #expect(r.settingsOnDisk["disableClaudeAiConnectors"] as? Bool == true)
    // the missing server is said once, plainly, with no value from any definition anywhere
    #expect(r.wait(5) { log.all.count >= 1 })
    usleep(1_000_000)  // timing-ok: a negative window, nothing may come in it
    let said = log.all.filter { $0.text.contains("nope") }
    #expect(said.count == 1 && said.first?.thread == "trip", "\(log.all)")
    #expect(said.first?.text == LaunchChange.missingServersLine(["nope"]))
    // no secret in anything the app writes or says
    let written = [r.talosHome + "/workers.json", r.talosHome + "/workers/trip/settings.json", r.talosHome + "/workers/trip/notice.json"]
    for p in written { #expect(!(String(data: FileManager.default.contents(atPath: p) ?? Data(), encoding: .utf8) ?? "").contains(secret), "\(p)") }
    #expect(!log.all.contains { $0.text.contains(secret) })
    #expect(!r.starts.joined().contains(secret))
    #expect(r.entry("trip")?.launched?.mcp_allow == ["github", "nope"])
  }

  @Test func anUnapprovedProjectServerIsNotLaunchedAndTheThreadIsToldHowToFixItOnce() throws {
    let r = try rig()
    defer { r.teardown() }
    // `local-db` is in the thread folder's .mcp.json and the owner has not approved it there
    try r.fenceConfig(#"{"cwd":"\#(r.home)/proj-a","mcp_allow":["github","local-db"]}"#)
    let log = notices(r)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.state("trip") == "failed" }, "\(r.why("trip"))")
    #expect(r.entry("trip")?.error?.code == "mode_escalation_denied")
    #expect(r.entry("trip")?.error?.axis == "mcp")
    #expect(r.starts.isEmpty, "nothing was launched")
    #expect(r.wait(5) { log.all.count >= 1 })
    usleep(1_000_000)
    #expect(log.all.count == 1, "\(log.all)")
    let text = log.all.first?.text ?? ""
    #expect(text.contains("local-db") && text.contains("claude mcp add -s local local-db") && text.contains("does not count"), "\(text)")
    #expect(!FileManager.default.fileExists(atPath: r.talosHome + "/workers/trip/mcp/mcp.json"), "a refused start left a file with server settings")
  }
}

@Suite("Lead fence: a live change", .serialized, .enabled(if: Rig.hasTmux))
struct LeadFenceChangeTests {
  func rig(extra: [String: String] = [:]) throws -> WorkerRig {
    let r = try WorkerRig(scenario: scenario, extraEnv: extra)
    r.env["FAKE_ARGV_DUMP"] = r.root + "/argv"
    r.env["FAKE_STATE_DIR"] = r.root + "/fake-state"  // numbers the starts, so the nth start has its own argv dump
    try r.fenceWorld()
    return r
  }

  func go(_ r: WorkerRig, settle: Double = 1, busyWindow: Double = 0.5) -> NoticeLog {
    let log = NoticeLog()
    r.manager(busyWindow: busyWindow)
    r.trackNotices(log)
    r.mgr.tune { $0.launchChangeSettle = settle }
    return log
  }

  @Test func aNewFolderStartsAFreshConversationAndTheThreadIsToldOnce() throws {
    let r = try rig()
    defer { r.teardown() }
    try r.fenceConfig(#"{"cwd":"\#(r.home)/proj-a"}"#)
    let log = go(r)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
    let old = try #require(r.entry("trip")?.session_id)
    try r.fenceConfig(#"{"cwd":"\#(r.home)/proj-b"}"#)
    #expect(r.wait(15) { r.starts.count == 2 && r.up("trip") }, "\(r.why("trip"))")
    let now = try #require(r.entry("trip")?.session_id)
    #expect(now != old && r.entry("trip")?.previous_ids == [old])
    #expect(r.argv(2).contains("--session-id") && !r.argv(2).contains("--resume"))
    #expect(r.entry("trip")?.cwd == r.home + "/proj-b")
    #expect(r.wait(5) { log.all.contains { $0.text == "Started a new conversation in this thread's new folder." } }, "\(log.all)")
    usleep(1_000_000)  // timing-ok: a negative window, nothing may come in it
    #expect(log.all.filter { $0.text.hasPrefix("Started a new conversation") }.count == 1, "\(log.all)")
  }

  @Test func aConfigChangeNeverCutsALongTurnNotEvenAfterTheOwnersStopLimit() throws {
    let r = try rig(extra: ["FAKE_RV_NOISE": "trip", "FAKE_RV_QUIET_ONCE": "1"])
    defer { r.teardown() }
    r.env["FAKE_RV_QUIET"] = r.root + "/quiet"
    try r.fenceConfig()
    _ = go(r, busyWindow: 2.5)
    r.mgr.tune { $0.stopLimit = 1.5 }  // an owner's tap would give up on the turn after this long
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.state("trip") == "busy" }, "\(r.why("trip"))")
    let pid = try #require(r.entry("trip")?.pane_pid)
    try r.fenceConfig(#"{"model":"sonnet"}"#)
    #expect(r.wait(10) { r.state("trip") == "stopping" }, "\(r.why("trip"))")
    usleep(2_500_000)  // timing-ok: well past the limit
    #expect(r.state("trip") == "stopping" && ProcessInspect.groupAlive(pid), "the running turn was cut by a config change")
    #expect(r.starts.count == 1)
    FileManager.default.createFile(atPath: r.root + "/quiet", contents: nil)
    #expect(r.wait(20) { r.starts.count == 2 }, "\(r.why("trip"))")
  }
}
