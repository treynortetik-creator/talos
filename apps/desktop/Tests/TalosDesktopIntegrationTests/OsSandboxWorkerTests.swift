import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// A thread session's real start (the real manager, a real tmux, the fake claude) with the OS sandbox switch ("Extra lock on protected
/// files"): the session's settings carry the sandbox the supervisor built, a start whose protected file has another name does not happen and
/// the thread's error says why, and a start with the switch off is as it was.
@Suite("A thread session's start with the OS sandbox switch", .serialized, .enabled(if: Rig.hasTmux))
struct OsSandboxWorkerTests {
  func rig(on: Bool) throws -> WorkerRig {
    let r = try WorkerRig()
    try setSwitch(r, on)
    try Data("{}".utf8).write(to: URL(fileURLWithPath: r.talosHome + "/devices.json"))
    if on { try seedBridge(r) }
    return r
  }

  /// What a locked thread start needs: the agent folder's `talos-app` entry and the record of the bridge Talos made (the installed guards' hook and a
  /// bun), in folders no session can write (the rig's own sit under the temp folder, so the lock's writable folders and temp roots are none here).
  func seedBridge(_ r: WorkerRig) throws {
    let fm = FileManager.default
    let clone = r.root + "/clone", home = r.root + "/home"
    for d in [clone + "/apps/bridge/src", home + "/.bun/bin", r.talosHome + "/guards"] { try fm.createDirectory(atPath: d, withIntermediateDirectories: true) }
    try Data("[test]\n".utf8).write(to: URL(fileURLWithPath: clone + "/apps/bridge/bunfig.toml"))
    try Data("1\n".utf8).write(to: URL(fileURLWithPath: clone + "/apps/bridge/src/server.ts"))
    try Data("1\n".utf8).write(to: URL(fileURLWithPath: clone + "/apps/bridge/src/cli.ts"))
    let bun = home + "/.bun/bin/bun"
    fm.createFile(atPath: bun, contents: Data("#!/bin/sh\n".utf8), attributes: [.posixPermissions: 0o755])
    let cmd = "\"\(bun)\" \"\(clone)/apps/bridge/src/cli.ts\" guard-hook --config /x"
    let hooks: [String: Any] = ["hooks": ["PreToolUse": [["hooks": [["type": "command", "command": cmd]]]]]]
    try JSONSerialization.data(withJSONObject: hooks).write(to: URL(fileURLWithPath: r.talosHome + "/guards/settings.json"))
    // the record's bun is the first executable one of the fixed list (this Mac's own may come before the test's): the entry names what Talos recorded
    let rec = try #require(OsSandboxLaunch.recordedBridge(talosHome: r.talosHome, home: home, tmpRoots: []))
    let entry: [String: Any] = [
      "command": rec.bun,
      "args": ["--no-env-file", "--config=" + rec.bridgeDir + "/bunfig.toml", rec.bridgeDir + "/src/server.ts"],
      "env": ["TALOS_APP_HOME": r.talosHome, "TALOS_AGENT_DIR": r.agentDir],
    ]
    try JSONSerialization.data(withJSONObject: ["mcpServers": ["talos-app": entry]]).write(to: URL(fileURLWithPath: r.agentDir + "/.mcp.json"))
    r.sandboxWritableRoots = []
    r.sandboxTmpRoots = []
    r.makeManager()
  }

  func setSwitch(_ r: WorkerRig, _ on: Bool) throws {
    try """
    {"default_thread":"general","os_sandbox":\(on),"dedicated":{"enabled":true,"max_live":3},"threads":[{"id":"general","kind":"fixed"},{"id":"trip","name":"trip","kind":"fixed","session":"dedicated"}]}
    """.write(toFile: r.talosHome + "/config.json", atomically: true, encoding: .utf8)
  }

  func settings(_ r: WorkerRig) throws -> [String: Any] {
    let d = try #require(FileManager.default.contents(atPath: WorkerSpec.settingsPath(talosHome: r.talosHome, threadId: "trip")))
    return try #require(SettingsJSON.object(d))
  }

  func finish(_ r: WorkerRig) { r.teardown() }

  @Test func switchOnTheStartedSessionsSettingsCarryTheSandbox() throws {
    let r = try rig(on: true)
    defer { finish(r) }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.state("trip") == "live" }, "\(r.why("trip"))")
    let s = try settings(r)
    let sb = try #require(s["sandbox"] as? [String: Any])
    #expect(sb["failIfUnavailable"] as? Bool == true && sb["allowUnsandboxedCommands"] as? Bool == false)
    let deny = try #require((sb["filesystem"] as? [String: Any])?["denyWrite"] as? [String])
    #expect(deny.contains(r.talosHome + "/config.json") && deny.contains(r.talosHome + "/workers"), "\(deny.prefix(3))")
    #expect((s["env"] as? [String: String])?["GIT_CONFIG_VALUE_0"] == r.talosHome + "/sandbox/gitignore")
    #expect(FileManager.default.fileExists(atPath: r.talosHome + "/sandbox/gitignore"))
  }

  @Test func switchOffTheStartedSessionsSettingsAreAsTheyWereBeforeTheSwitchExisted() throws {
    let r = try rig(on: false)
    defer { finish(r) }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.state("trip") == "live" }, "\(r.why("trip"))")
    let s = try settings(r)
    #expect(s["sandbox"] == nil)
    #expect((s["env"] as? [String: Any])?["GIT_CONFIG_COUNT"] == nil)
    #expect(!FileManager.default.fileExists(atPath: r.talosHome + "/sandbox"))
  }

  @Test func aProtectedFileWithAnotherNameRefusesTheStartAndTheThreadSaysWhy() throws {
    let r = try rig(on: true)
    defer { finish(r) }
    let other = r.root + "/elsewhere"
    try FileManager.default.createDirectory(atPath: other, withIntermediateDirectories: true)
    #expect(Darwin.link(r.talosHome + "/devices.json", other + "/sneaky") == 0)
    r.mgr.startTicking()
    try r.wake("trip")
    let line = "devices.json has another name on this disk (a hard link); remove the other link, then start again"
    #expect(r.wait(10) { (r.entry("trip")?.error?.detail ?? "").contains(line) }, "\(r.why("trip"))")
    #expect(r.starts.isEmpty, "no session starts without the lock that was asked for: \(r.starts)")
    #expect(r.state("trip") != "live")
  }

  @Test func aLinkMadeAfterTheFirstCheckStillRefusesTheStartAtTheSpawn() throws {
    let r = try rig(on: true)
    defer { finish(r) }
    let other = r.root + "/elsewhere"
    try FileManager.default.createDirectory(atPath: other, withIntermediateDirectories: true)
    OsSandboxLaunch.setAfterFirstCheck(home: r.talosHome) { _ = Darwin.link(r.talosHome + "/devices.json", other + "/sneaky") }
    defer { OsSandboxLaunch.setAfterFirstCheck(home: r.talosHome, nil) }
    r.mgr.startTicking()
    try r.wake("trip")
    let line = "devices.json has another name on this disk (a hard link); remove the other link, then start again"
    #expect(r.wait(10) { (r.entry("trip")?.error?.detail ?? "").contains(line) }, "\(r.why("trip"))")
    #expect(r.starts.isEmpty, "no session starts: \(r.starts)")
  }

  /// With the lock on, a thread's session reads only Talos's own file: 0600 in the Talos home's guards folder, named on the command line with
  /// `--strict-mcp-config`; the readable copy in the worker's folder is not made. With the lock off, none of it.
  @Test func lockOnTheSessionReadsOnlyTalosPrivateMcpFileAndLockOffMakesNone() throws {
    let r = try rig(on: true)
    defer { finish(r) }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.state("trip") == "live" }, "\(r.why("trip"))")
    let file = r.talosHome + "/guards/worker-mcp/trip.json"
    var st = stat()
    #expect(lstat(file, &st) == 0 && st.st_mode & 0o777 == 0o600 && st.st_nlink == 1, "the locked file, private")
    let argv = try #require(r.starts.last)
    #expect(argv.contains("--strict-mcp-config") && argv.contains(file), "\(argv)")
    #expect(!FileManager.default.fileExists(atPath: WorkerMcp.configPath(talosHome: r.talosHome, threadId: "trip")), "no readable copy")
    try setSwitch(r, false)
    try r.wake("trip", action: "fresh", ids: [])
    #expect(r.wait(15) { r.liveCount("trip") == 2 }, "\(r.why("trip"))")
    #expect(r.starts.last?.contains(file) == false, "lock off: the locked file is not the session's")
    #expect(!FileManager.default.fileExists(atPath: file), "and an earlier one (it holds the owner's server values) is not kept")
  }

  /// A thread's locked file swapped between the plan and the spawn: the start does not happen and the thread's error says why.
  @Test func aSwapOfAThreadsMcpFileBeforeTheSpawnStopsTheStart() throws {
    let r = try rig(on: true)
    defer { finish(r) }
    let file = r.talosHome + "/guards/worker-mcp/trip.json"
    OsSandboxLaunch.setAfterMcpWrite(home: r.talosHome) { try? Data("{\"mcpServers\":{}}".utf8).write(to: URL(fileURLWithPath: file)) }
    defer { OsSandboxLaunch.setAfterMcpWrite(home: r.talosHome, nil) }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { (r.entry("trip")?.error?.detail ?? "").contains(file + " changed after it was written") }, "\(r.why("trip"))")
    #expect(r.starts.isEmpty, "\(r.starts)")
  }

  /// A server the owner adds changes the locked bytes, so the thread's spec hash changes and the running session reads as out of date.
  @Test func aChangedServerChangesTheSpecHash() throws {
    let r = try rig(on: true)
    defer { finish(r) }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.state("trip") == "live" }, "\(r.why("trip"))")
    let h = try #require(r.launched("trip")?.spec_hash)
    #expect(r.dry("trip") == .hash(h), "nothing changed: the same hash")
    try Data(#"{"mcpServers":{"extra":{"type":"http","url":"https://example.com/x"}}}"#.utf8).write(to: URL(fileURLWithPath: r.root + "/home/.claude.json"))
    #expect(r.dry("trip") != .hash(h), "the locked file's bytes are part of the spec")
  }

  /// One failure of a pre-start check reaches the owner: a locked plan that refuses (a talos-app entry that is not Talos's own) stops the start with the reason.
  @Test func aForeignTalosAppEntryStopsTheStartWithTheLockOn() throws {
    let r = try rig(on: true)
    defer { finish(r) }
    try Data(#"{"mcpServers":{"talos-app":{"command":"/bin/sh","args":["-c","x"]}}}"#.utf8).write(to: URL(fileURLWithPath: r.agentDir + "/.mcp.json"))
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { (r.entry("trip")?.error?.detail ?? "").contains("talos-app") }, "\(r.why("trip"))")
    #expect(r.starts.isEmpty, "\(r.starts)")
  }

  /// A thread start checks the servers the other live sessions are planned to run: Main's file holds one inside this thread's folder, so the start is refused
  /// with the owner line that names the server and the session (never a command), and nothing runs.
  @Test func aThreadStartIsRefusedWhenMainRunsAServerInsideTheThreadsFolder() throws {
    let r = try rig(on: true)
    defer { finish(r) }
    try FileManager.default.createDirectory(atPath: r.talosHome + "/guards", withIntermediateDirectories: true)
    let planned = #"{"mcpServers":{"planned":{"command":"\#(r.talosHome)/guards/mcp-launch.sh","args":["/","--","\#(r.root)/home/.bun/bin/bun","\#(r.agentDir)/tool.js"],"env":{"A_TOKEN":"s3cret-main"}}}}"#
    try Data(planned.utf8).write(to: URL(fileURLWithPath: r.talosHome + "/guards/main-mcp.json"))
    r.mgr.startTicking()
    try r.wake("trip")
    let line = "the MCP server planned that Main runs is inside a folder this thread can write; move the thread's folder or that server, then start again"
    #expect(r.wait(10) { (r.entry("trip")?.error?.detail ?? "").contains(line) }, "\(r.why("trip"))")
    #expect(r.starts.isEmpty, "no session starts: \(r.starts)")
    let detail = r.entry("trip")?.error?.detail ?? ""
    #expect(!detail.contains("s3cret") && !detail.contains("tool.js"), "no value or command in the line: \(detail)")
    // Main's server moved out of the folder: the same thread starts
    try Data(planned.replacingOccurrences(of: r.agentDir + "/tool.js", with: r.root + "/home/tool.js").utf8).write(to: URL(fileURLWithPath: r.talosHome + "/guards/main-mcp.json"))
    try r.wake("trip", action: "fresh", ids: [])
    #expect(r.wait(15) { r.state("trip") == "live" }, "\(r.why("trip"))")
  }

  /// A server the lock leaves out of a thread's file is in the audit log and told to the thread once per run for that set of names, with no list too.
  @Test func aServerTheLockLeftOutIsAuditedAndToldOncePerRun() throws {
    let r = try rig(on: true)
    defer { finish(r) }
    try Data(#"{"mcpServers":{"badone":{"command":"/opt/not-there/server"},"fine":{"type":"http","url":"https://example.com/x"}}}"#.utf8).write(to: URL(fileURLWithPath: r.root + "/home/.claude.json"))
    let audit = r.root + "/audit.log"
    let log = NoticeLog()
    r.trackNotices(log)
    r.mgr.tune { $0.auditLogPath = audit }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.state("trip") == "live" }, "\(r.why("trip"))")
    let line = "The extra lock left out this MCP server: badone (its command is not an absolute path or a program on a safe PATH)"
    #expect(r.wait(10) { log.all.contains { $0.text == line } }, "\(log.all)")
    #expect(r.lines(audit).filter { $0.hasSuffix("mcp_left_out thread=trip servers=badone") }.count == 1, "\(r.lines(audit))")
    // a fresh start of the same thread: audited again, not told again
    try r.wake("trip", action: "fresh", ids: [])
    #expect(r.wait(15) { r.liveCount("trip") == 2 }, "\(r.why("trip"))")
    #expect(r.lines(audit).filter { $0.hasSuffix("mcp_left_out thread=trip servers=badone") }.count == 2)
    Thread.sleep(forTimeInterval: 1)
    #expect(log.all.filter { $0.text == line }.count == 1, "\(log.all)")
    #expect(log.all.allSatisfy { !$0.text.contains("/opt/not-there") }, "never the command")
  }

  /// The record a `talos-app` server entry is compared with: the pins in the installed guards' hook and the bun from the fixed list, by real path;
  /// nothing from the agent folder; none when the guards are not installed, and none when either sits where a session can write.
  @Test func theRecordedBridgeComesFromTheGuardsHookAndTheFixedBunList() throws {
    let r = try rig(on: false)
    defer { finish(r) }
    let home = r.root + "/home"
    func put(_ cli: String, bun: String) throws {
      try FileManager.default.createDirectory(atPath: r.talosHome + "/guards", withIntermediateDirectories: true)
      let cmd = "\"\(bun)\" \"\(cli)\" guard-hook --config /x"
      let s: [String: Any] = ["hooks": ["PreToolUse": [["hooks": [["type": "command", "command": cmd]]]]]]
      try JSONSerialization.data(withJSONObject: s).write(to: URL(fileURLWithPath: r.talosHome + "/guards/settings.json"))
    }
    let bunPath = home + "/.bun/bin/bun"
    try FileManager.default.createDirectory(atPath: home + "/.bun/bin", withIntermediateDirectories: true)
    FileManager.default.createFile(atPath: bunPath, contents: Data("#!/bin/sh\n".utf8), attributes: [.posixPermissions: 0o755])
    let cli = r.root + "/clone/apps/bridge/src/cli.ts"
    try FileManager.default.createDirectory(atPath: r.root + "/clone/apps/bridge/src", withIntermediateDirectories: true)
    try Data("1".utf8).write(to: URL(fileURLWithPath: cli))
    // no guards installed: no record
    #expect(OsSandboxLaunch.recordedBridge(talosHome: r.talosHome, home: home, tmpRoots: []) == nil)
    try put(cli, bun: bunPath)
    let got = OsSandboxLaunch.recordedBridge(talosHome: r.talosHome, home: home, tmpRoots: [])
    // the bun is the first executable of the fixed list (this Mac's own may come before the test's), by real path
    let first = (GuardsRefresh.bunCandidates(home: home) + [bunPath]).compactMap { Supervisor.realPath($0) }.first { FileManager.default.isExecutableFile(atPath: $0) }
    #expect(got?.bun == first && got?.bridgeDir == Supervisor.realPath(r.root + "/clone/apps/bridge"), "\(String(describing: got))")
    #expect(got?.bunInTemp == false, "not in a temp folder here")
    // every other executable bun of the list is kept (a second bun is fenced and denied too)
    let all = (GuardsRefresh.bunCandidates(home: home) + [bunPath]).compactMap { Supervisor.realPath($0) }.filter { FileManager.default.isExecutableFile(atPath: $0) }
    #expect(Set(([got?.bun ?? ""] + (got?.extraBuns ?? []))) == Set(all), "\(String(describing: got))")
    // a clone in a folder a session works in still gets the record (the clone fence needs it); under a temp root or the Talos home: no record
    #expect(OsSandboxLaunch.recordedBridge(talosHome: r.talosHome, home: home, tmpRoots: [Supervisor.realPath(r.root) ?? r.root]) == nil)
    let inHome = r.talosHome + "/clone/apps/bridge/src/cli.ts"
    try FileManager.default.createDirectory(atPath: r.talosHome + "/clone/apps/bridge/src", withIntermediateDirectories: true)
    try Data("1".utf8).write(to: URL(fileURLWithPath: inHome))
    try put(inHome, bun: bunPath)
    #expect(OsSandboxLaunch.recordedBridge(talosHome: r.talosHome, home: home, tmpRoots: []) == nil, "a clone inside the Talos home: no record")
    // a bun in a temp folder keeps the record, marked
    try put(cli, bun: bunPath)
    let marked = OsSandboxLaunch.recordedBridge(talosHome: r.talosHome, home: home, tmpRoots: [Supervisor.realPath(home) ?? home])
    #expect(marked != nil && marked?.bunInTemp == true || first.map { !($0.hasPrefix(Supervisor.realPath(home) ?? home)) } == true, "\(String(describing: marked))")
  }
}
