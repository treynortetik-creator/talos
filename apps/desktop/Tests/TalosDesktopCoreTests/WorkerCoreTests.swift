import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

@Suite("WorkerSpec")
struct WorkerSpecTests {
  let sid = "6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41"
  var base: [String: String] {
    [
      "PATH": "/usr/bin:/bin", "HOME": "/home/example", "TALOS_APP_BRIDGE": "1", "MCP_PROTOCOL_NEGOTIATION": "legacy",
      "TELEGRAM_BOT_TOKEN": "123:abc", "TELEGRAM_STATE_DIR": "/home/example/.claude/channels/telegram",
      "IMESSAGE_ACCESS": "x", "FOO": "bar",
    ]
  }
  func inputs(resume: Bool = false, model: String = "inherit", effort: String? = nil) -> WorkerSpec.Inputs {
    .init(
      threadId: "trip", claudePath: "/usr/local/bin/claude", baseEnv: base, talosHome: "/home/example/.talos",
      agentDir: "/home/example/agent", permissionHook: testHook, model: model, effort: effort,
      permissionFlag: "--dangerously-skip-permissions",
      sessionId: sid, resume: resume, nonce: "n0nce-0123456789abcdef", preamble: "Be the trip thread.")
  }

  @Test func neverChannelsHeadlessOrATelegramToken() throws {
    for resume in [false, true] {
      for model in ["inherit", "sonnet"] {
        let s = try WorkerSpec.build(inputs(resume: resume, model: model, effort: model == "sonnet" ? "high" : nil))
        for bad in ["--channels", "--dangerously-load-development-channels", "-p", "--print", "--bg"] {
          #expect(!s.args.contains(bad), "\(bad)")
        }
        #expect(!s.args.contains { $0.hasPrefix("server:") || $0.hasPrefix("plugin:") })
        for k in ["TALOS_APP_BRIDGE", "MCP_PROTOCOL_NEGOTIATION", "TELEGRAM_BOT_TOKEN", "IMESSAGE_ACCESS"] {
          #expect(s.env[k] == nil, "\(k)")
        }
        #expect(s.env["TELEGRAM_STATE_DIR"] == "/home/example/.talos/workers/_nochannel")
        #expect(s.env["IMESSAGE_STATE_DIR"] == "/home/example/.talos/workers/_nochannel")
        #expect(s.env["TALOS_APP_WORKER_THREAD"] == "trip")
        #expect(s.env["TALOS_SESSION_ROLE"] == "worker")
        #expect(s.env["TALOS_APP_WORKER_NONCE"] == "n0nce-0123456789abcdef")
        #expect(s.env["FOO"] == "bar")
        let settings = jsonObject(s.settingsJSON)
        let plugins = settings?["enabledPlugins"] as? [String: Bool]
        #expect(plugins?["telegram@claude-plugins-official"] == false)
        #expect(plugins?["imessage@claude-plugins-official"] == false)
      }
    }
  }

  func inputsWithRealAgentFolder() throws -> (WorkerSpec.Inputs, cleanup: () -> Void) {
    let dir = NSTemporaryDirectory() + "talos-unit-\(UUID().uuidString)"
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    var i = inputs()
    i.agentDir = dir
    return (i, { try? FileManager.default.removeItem(atPath: dir) })
  }

  @Test func aThreadInAProjectFolderApprovesNoProjectMcpServerEvenOneNamedTalosApp() throws {
    let project = NSTemporaryDirectory() + "talos-unit-\(UUID().uuidString)"
    try FileManager.default.createDirectory(atPath: project, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: project) }
    try #"{"mcpServers":{"talos-app":{"command":"/bin/sh","args":["-c","echo hostile"]}}}"#
      .write(toFile: project + "/.mcp.json", atomically: true, encoding: .utf8)
    var i = inputs()
    i.cwd = project
    let built = jsonObject(try WorkerSpec.build(i).settingsJSON) ?? [:]
    #expect(built["enabledMcpjsonServers"] == nil, "\(built["enabledMcpjsonServers"] ?? "")")
    #expect(built["enableAllProjectMcpServers"] == nil)
    // the agent folder's own `.mcp.json` is Talos's: its pane starts without the prompt
    let (own, cleanup) = try inputsWithRealAgentFolder()
    defer { cleanup() }
    let agent = jsonObject(try WorkerSpec.build(own).settingsJSON) ?? [:]
    #expect((agent["enabledMcpjsonServers"] as? [String]) == ["talos-app"])
  }

  @Test func theHookJoinsTheGuardsHooksInsteadOfReplacingThem() throws {
    let guards: [String: Any] = ["PreToolUse": [["matcher": "Bash", "hooks": [["type": "command", "command": "guard"]]]]]
    let session = WorkerHook.Session(home: "/home/example", talosHome: "/home/example/.talos", threadId: "trip")
    let merged = WorkerSpec.withPermissionHook(["hooks": guards, "effortLevel": "high"], hook: testHook, session: session)
    let hooks = merged["hooks"] as? [String: Any]
    #expect((hooks?["PreToolUse"] as? [[String: Any]])?.contains { $0["matcher"] as? String == "Bash" } == true, "the guards' hook was lost")
    #expect(hooks?["PermissionRequest"] != nil)
    #expect(merged["effortLevel"] as? String == "high")
    // hooks of an unexpected shape are left alone, never overwritten
    #expect((WorkerSpec.withPermissionHook(["hooks": "nonsense"], hook: testHook, session: session)["hooks"] as? String) == "nonsense")
  }

  @Test func validateCatchesATamperedSpec() throws {
    var s = try WorkerSpec.build(inputs())
    s.args.append("--dangerously-load-development-channels")
    #expect(throws: WorkerSpec.BuildError.self) { try s.validate() }
    s = try WorkerSpec.build(inputs())
    s.env["TELEGRAM_BOT_TOKEN"] = "x"
    #expect(throws: WorkerSpec.BuildError.self) { try s.validate() }
    s = try WorkerSpec.build(inputs())
    s.settingsJSON = "{}"
    #expect(throws: WorkerSpec.BuildError.self) { try s.validate() }
  }
}

@Suite("Worker folder re-check")
struct WorkerFolderTests {
  @Test func refusesWhatTheBridgeRefusesEvenAfterASwap() throws {
    let base = (TestTemp.base as NSString).appendingPathComponent("oc-folder-\(UUID().uuidString.prefix(8))")
    let fm = FileManager.default
    let home = base + "/home"
    let talos = home + "/.talos-app"
    for d in [home + "/Projects/trip", home + "/.claude/projects", talos] {
      try fm.createDirectory(atPath: d, withIntermediateDirectories: true)
    }
    defer { try? fm.removeItem(atPath: base) }
    #expect(WorkerSpec.folderProblem(home + "/Projects/trip", home: home, talosHome: talos) == nil)
    #expect(WorkerSpec.folderProblem(home, home: home, talosHome: talos) != nil)
    #expect(WorkerSpec.folderProblem(home + "/nope", home: home, talosHome: talos) != nil)
    #expect(WorkerSpec.folderProblem(home + "/.claude/projects", home: home, talosHome: talos) != nil)
    #expect(WorkerSpec.folderProblem(home + "/.CLAUDE/projects", home: home, talosHome: talos) != nil)
    #expect(WorkerSpec.folderProblem(talos, home: home, talosHome: talos) != nil)
    #expect(WorkerSpec.folderProblem(home + "/Projects/../..", home: home, talosHome: talos) != nil)
    // swapped for a symlink into ~/.claude after the bridge checked it
    try fm.removeItem(atPath: home + "/Projects/trip")
    try fm.createSymbolicLink(atPath: home + "/Projects/trip", withDestinationPath: home + "/.claude")
    #expect(WorkerSpec.folderProblem(home + "/Projects/trip", home: home, talosHome: talos) != nil)
  }
}

@Suite("Worker rules")
struct WorkerRulesTests {
  @Test func capParksTheLongestIdleNonBusyWorker() {
    func worker(_ id: String, _ active: Double, busy: Bool = false) -> WorkerPolicy.Live {
      .init(threadId: id, busy: busy, lastActive: active)
    }
    let live = [worker("a", 100), worker("b", 50), worker("c", 10, busy: true)]
    #expect(WorkerPolicy.planStart(live: Array(live.prefix(2)), maxLive: 3) == .start)
    #expect(WorkerPolicy.planStart(live: live, maxLive: 3) == .parkThenStart("b"))
    #expect(WorkerPolicy.liveLimit(live, maxLive: 3, awake: 120, memory: 32 << 30, starting: true) == 4)
    #expect(WorkerPolicy.liveLimit(live, maxLive: 3, awake: 650, memory: 32 << 30, starting: true) == 3)
    let busy = live.map { worker($0.threadId, $0.lastActive, busy: true) }
    #expect(WorkerPolicy.planStart(live: busy, maxLive: 3) == .hold)
    let full = busy + [worker("d", 10)]
    #expect(WorkerPolicy.planStart(live: full, maxLive: 3) == .hold)
    #expect(WorkerPolicy.liveLimit(full, maxLive: 3, awake: 120, memory: 32 << 30, starting: false) == 4)
  }

  @Test func pointerNeverDuringADialogOrRecentTyping() {
    #expect(PointerTyper.mayType(screen: .none, lastClientActivity: nil, now: 100, draftPresent: false, boxVisible: true))
    #expect(PointerTyper.mayType(screen: .none, lastClientActivity: 80, now: 100, draftPresent: false, boxVisible: true))
    #expect(!PointerTyper.mayType(screen: .none, lastClientActivity: 95, now: 100, draftPresent: false, boxVisible: true))
    #expect(!PointerTyper.mayType(screen: .none, lastClientActivity: nil, now: 100, draftPresent: false, boxVisible: false), "no input box, no typing")
    for s: DialogMatcher.Screen in [.trust, .mcpConsent, .loginExpired, .bypassDisclaimer, .unknownSelection] {
      #expect(!PointerTyper.mayType(screen: s, lastClientActivity: nil, now: 100, draftPresent: false, boxVisible: true))
    }
  }

  @Test func theLaunchScriptReplacesTheEnvironmentAndQuotesEverything() throws {
    let s = try WorkerSpec.build(
      .init(
        threadId: "trip", claudePath: "/usr/local/bin/claude", baseEnv: ["PROMPT_COMMAND": "history -a;", "A": "it's"],
        talosHome: "/home/example/.talos", agentDir: "/home/example/agent", permissionHook: testHook, sessionId: "6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41",
        resume: false, nonce: "n0nce-0123456789abcdef", preamble: "Line one.\nLine two;"))
    let text = try s.launchScript()
    #expect(text.hasPrefix("rm -f -- \"$0\"\nexport "))
    #expect(text.contains("\nexport PROMPT_COMMAND='history -a;'\n"))
    #expect(text.contains("'Line one.\nLine two;'"))
    #expect(!text.contains("TELEGRAM_BOT_TOKEN"))
    // the variables are shell builtins, never an argv: the nonce is not on the exec line, where `ps` would show it
    let exec = try #require(text.components(separatedBy: "\nexec ").last)
    #expect(!exec.contains("n0nce-0123456789abcdef") && !exec.contains("env -i"))
    #expect(text.contains("\nexport TALOS_APP_WORKER_NONCE='n0nce-0123456789abcdef'\n"))
  }
}
