import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// `Talos --update-check` (WorkerUpdateCheck.swift): the read-only report of what an update would restart, against sessions the real
/// start launched (real private tmux, the fake claude) and then read by a manager of its own that never ticks, as the command makes it.
@Suite("Update check report (Mac)", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerUpdateCheckTests {
  static let secrets = ["SECRETNAME", "SECRETPATH", "SECRETFILE", "SECRETENV", "SECRETSETTING", "SECRETCFG", "SECRETKEY", "sha256:"]

  /// A report manager as `UpdateCheckCLI` makes one: the rig's launch settings, a tmux that only logs that it was called, the audit
  /// log the rig's manager used (so an audit would be seen), and never a tick.
  static func reportManager(_ r: WorkerRig, tmuxLog: String, launchEnv: [String: String], baseEnv: [String: String]? = nil) throws
    -> WorkerManager
  {
    let fake = (tmuxLog as NSString).deletingLastPathComponent + "/tmux"
    try "#!/bin/sh\necho called >> '\(tmuxLog)'\nexit 1\n".write(toFile: fake, atomically: true, encoding: .utf8)
    chmod(fake, 0o755)
    var o = WorkerManager.Options(
      talosHome: r.talosHome, agentDir: r.agentDir, claudePath: Rig.fixtures + "/claude", permissionFlag: "--dangerously-skip-permissions",
      tmux: fake, tmuxConf: "/nonexistent")
    o.permissionHook = r.hookSource
    o.home = r.root + "/home"
    o.auditLogPath = r.auditPath
    let e = baseEnv ?? r.env
    let m = WorkerManager(options: o, probe: LiveSystem(loginEnv: { e }), baseEnv: { e })
    m.updateRestart.launchEnv = { launchEnv }
    m.postNotice = { _, _ in
      Issue.record("the report posted a line")
      return .failed
    }
    return m
  }

  static func run(_ m: WorkerManager, _ args: [String] = [], loginEnvKnown: Bool = true) -> (code: Int32, out: [String], err: [String]) {
    var out: [String] = []
    var err: [String] = []
    let code = UpdateCheckCommand.run(args, out: { out.append($0) }, err: { err.append($0) }, check: { m.updateCheck(loginEnvKnown: loginEnvKnown) })
    return (code, out, err)
  }

  static func editWorkers(_ r: WorkerRig, _ edit: (inout [String: Any]) -> Void) throws {
    let path = r.talosHome + "/workers.json"
    var root = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as? [String: Any])
    var threads = root["threads"] as? [String: Any] ?? [:]
    edit(&threads)
    root["threads"] = threads
    try JSONSerialization.data(withJSONObject: root, options: [.sortedKeys]).write(to: URL(fileURLWithPath: path))
  }

  static func config(_ r: WorkerRig, _ threads: [(id: String, opts: String)]) throws {
    // a thread's display name, a stray setting and an entry that is not a thread (said once by the app, never by the report)
    let list = threads.map {
      "{\"id\":\"\($0.id)\",\"name\":\"SECRETNAME \($0.id)\",\"kind\":\"fixed\",\"session\":\"dedicated\",\"session_opts\":{\($0.opts)}}"
    }.joined(separator: ",")
    try """
    {"default_thread":"general","note":"SECRETCFG","dedicated":{"enabled":true,"max_live":6},"threads":[{"id":"general","kind":"fixed"},\(list),7]}
    """.write(toFile: r.talosHome + "/config.json", atomically: true, encoding: .utf8)
  }

  /// Five sessions the real start launched (two in the agent folder, three in folders of their own) and three records written by hand
  /// (an older build's, one whose folder is gone, one parked); then the edits that make each state. Every secret-looking string sits
  /// where a careless report could print it.
  /// `base`: the environment the sessions start on, made from the rig's (nil: the rig's own).
  static func fixture(base: ((WorkerRig) -> [String: String])? = nil) throws -> (r: WorkerRig, folders: [String: String], launchEnv: [String: String]) {
    let r = try WorkerRig(threads: [], extraEnv: ["MY_TOKEN": "SECRETENV"])
    if let base { r.env = base(r) }
    let launchEnv = ["API_KEY": "SECRETSETTING"]
    var folders: [String: String] = [:]
    for id in ["proj", "both", "turn", "gone"] {
      let d = r.root + "/home/\(id)-SECRETPATH"
      try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true)
      try "SECRETFILE: how to work in \(id)\n".write(toFile: d + "/CLAUDE.md", atomically: true, encoding: .utf8)
      folders[id] = d
    }
    try "SECRETFILE agent folder rules\n".write(toFile: r.agentDir + "/CLAUDE.md", atomically: true, encoding: .utf8)
    try r.instructions("agent", "You are the agent thread. SECRETFILE")
    func opts(_ id: String, model: String? = nil) -> String {
      ([folders[id].map { "\"cwd\":\"\($0)\"" }] + [model.map { "\"model\":\"\($0)\"" }]).compactMap { $0 }.joined(separator: ",")
    }
    let all = ["trip", "agent", "proj", "both", "turn", "old", "gone", "nap"]
    try config(r, all.map { ($0, opts($0)) })
    r.makeManager().updateRestart.launchEnv = { launchEnv }
    r.mgr.startTicking()
    for id in ["trip", "agent", "proj", "both", "turn"] {
      try r.wake(id)
      #expect(r.wait(15) { r.liveCount(id) == 1 }, "\(r.why(id))")
    }
    #expect(r.launched("proj")?.instructions_hash != nil, "a session outside the agent folder records its instructions' digest")
    #expect(r.launched("trip")?.instructions_hash == nil && r.launched("agent")?.instructions_hash == nil, "never in the agent folder")
    r.mgr.detach()
    usleep(300_000)
    // the edits: instructions only, instructions and a setting, a setting while in a turn, the agent folder's thread's own instructions,
    // the agent folder's own CLAUDE.md (never hashed: its sessions stay unchanged)
    try "SECRETFILE: edited\n".write(toFile: folders["proj"]! + "/CLAUDE.md", atomically: true, encoding: .utf8)
    try "SECRETFILE: edited too\n".write(toFile: folders["both"]! + "/CLAUDE.md", atomically: true, encoding: .utf8)
    try r.instructions("agent", "You are the agent thread, edited. SECRETFILE")
    try "SECRETFILE agent folder rules, edited\n".write(toFile: r.agentDir + "/CLAUDE.md", atomically: true, encoding: .utf8)
    try config(r, all.map { id in (id, opts(id, model: id == "both" || id == "turn" ? "opus" : nil)) })
    let sid = r.entry("trip")?.session_id ?? "11111111-2222-4333-8444-555555555555"
    try editWorkers(r) { threads in
      // the fake's sessions answered their first message: out of their turn (only "turn" is in one)
      for id in ["trip", "agent", "proj", "both"] {
        var e = threads[id] as? [String: Any] ?? [:]
        e["state"] = "live"
        e["turn_started_at"] = nil
        threads[id] = e
      }
      var turn = threads["turn"] as? [String: Any] ?? [:]
      turn["state"] = "busy"
      turn["turn_started_at"] = ISOTime.string(Date().timeIntervalSince1970)
      threads["turn"] = turn
      // an older build's record: running, no launch record
      threads["old"] = ["state": "live", "session_id": sid, "tmux": "t-old", "cwd": r.agentDir]
      // a running session whose folder has gone: a start now is refused
      threads["gone"] = ["state": "live", "session_id": sid, "tmux": "t-gone", "cwd": folders["gone"]!,
                         "launched": ["cwd": folders["gone"]!, "model": "inherit", "spec_hash": "sha256:" + String(repeating: "a", count: 64)]]
      // parked: its next start takes the new spec anyway, so an update restarts nothing
      threads["nap"] = ["state": "parked", "session_id": sid, "tmux": "t-nap", "cwd": r.agentDir]
      // a key that is no thread id, with text that would paint the screen
      threads["\u{1b}[31mSECRETKEY\nfake  unchanged"] = ["state": "live", "session_id": sid, "tmux": "t-x", "cwd": r.agentDir]
    }
    try FileManager.default.removeItem(atPath: folders["gone"]!)
    return (r, folders, launchEnv)
  }

  static let expected = [
    "agent  spec changed", "both  spec changed", "gone  unknown (dry plan refused)", "old  no record", "proj  instructions changed",
    "trip  unchanged", "turn  busy (would wait)", "7 sessions: 1 unchanged, 4 to restart, 1 no record, 1 unknown",
  ]

  @Test func eachStateFromRealStartsAndTheOutputHoldsOnlyIdsStatesAndTheCount() throws {
    let (r, _, launchEnv) = try Self.fixture()
    defer { r.teardown() }
    let log = r.root + "-tmux/calls"
    try FileManager.default.createDirectory(atPath: (log as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: (log as NSString).deletingLastPathComponent) }
    let m = try Self.reportManager(r, tmuxLog: log, launchEnv: launchEnv)
    let res = Self.run(m)
    #expect(res.code == 0)
    #expect(res.err == [])
    #expect(res.out == Self.expected, "\(res.out) \(r.auditLines)")
    let text = (res.out + res.err).joined(separator: "\n")
    for s in Self.secrets { #expect(!text.contains(s), "\(s) in the output") }
    for l in res.out.dropLast() { #expect(l.range(of: #"^[a-z][a-z0-9_]*  (unchanged|spec changed|instructions changed|no record|busy \(would wait\)|unknown \(dry plan refused\))$"#, options: .regularExpression) != nil, "\(l)") }
    #expect(!text.contains(r.root) && !text.contains("/"), "no path")
    #expect(!FileManager.default.fileExists(atPath: log), "tmux was run")
    // the same look twice gives the same answer (nothing of the first stayed in the manager)
    #expect(Self.run(m).out == Self.expected)
  }

  // MARK: the caller's environment and desktop.json (Fable R1-1, R1-2)

  /// What the caller (a Terminal) has: the rig's home, and nothing else of its own.
  static func cleanCaller(_ r: WorkerRig) -> [String: String] {
    ["HOME": r.root + "/home", "USER": "alex", "LOGNAME": "alex", "SHELL": "/bin/zsh", "TMPDIR": NSTemporaryDirectory(), "LANG": "en_US.UTF-8"]
  }

  /// The rig's fake-claude switches, as desktop.json `env` would carry them (they ride over the login shell's).
  static func overrides(_ r: WorkerRig) -> [String: String] { r.env.filter { !["PATH", "HOME", "LANG"].contains($0.key) } }

}
