import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// Option C (docs/OPTION-C.md), the pure half: WorkerSpec, the shared files (decoded from the protocol package's own
/// fixtures), the cap and the pointer guard.
let protocolFixtures: String = {
  let here = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
  return here.appendingPathComponent("../../../../packages/protocol/fixtures/option-c").standardized.path
}()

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

  @Test func aWorkersSettingsRegisterThePermissionHookItWasGiven() throws {
    let s = try WorkerSpec.build(inputs())
    let settings = jsonObject(s.settingsJSON)
    let entries = (settings?["hooks"] as? [String: Any])?["PermissionRequest"] as? [[String: Any]]
    #expect(entries?.count == 1)
    #expect(entries?.first?["matcher"] == nil, "a matcher would leave some tools out")
    let hook = (entries?.first?["hooks"] as? [[String: Any]])?.first
    #expect(hook?["type"] as? String == "command")
    #expect(hook?["timeout"] as? Int == 3600)  // a backstop: Claude Code ends the hook when the prompt is answered or auto-blocked
    let cmd = hook?["command"] as? String ?? ""
    // `/home/example` is not on this machine: the hook runs with this account's real home instead (Apple's tools stall on a missing one)
    let realHome = WorkerHook.hookHome("/home/example")
    #expect(realHome == NSHomeDirectory())
    let session = WorkerHook.Session(home: realHome, talosHome: "/home/example/.talos", threadId: "trip", folder: "/home/example/agent", folderHooksCount: false)
    #expect(cmd == WorkerHook.command(testHook, for: session), "\(cmd)")
    // the hook's hub, thread, home and folder are this start's, written as text: the session's environment cannot name others (R1-1)
    #expect(cmd.contains("exec /usr/bin/env -i HOME=\(WorkerHook.quote(realHome)) ") && cmd.contains(" TALOS_APP_HOME='/home/example/.talos' TALOS_APP_WORKER_THREAD='trip' "), "\(cmd)")
    #expect(cmd.contains(" TALOS_APP_HOOK_CHECK_DIR='/home/example/agent' TALOS_APP_HOOK_CHECK_HOOKS=0 "), "the agent folder's kit hooks do not count: \(cmd)")
    #expect(!cmd.contains("n0nce-0123456789abcdef"), "the thread's proof is passed through, never written into the settings")
    // no session may edit the Claude Code settings of a folder a thread session works in, or the owner's: they add variables and
    // hooks to the shell that runs this hook
    var i = inputs()
    i.cwd = "/home/example/trip"
    i.otherFolders = ["/home/example/garden"]
    i.baseEnv["CLAUDE_CONFIG_DIR"] = "/home/example/cfg"
    let deny = ((jsonObject(try WorkerSpec.build(i).settingsJSON)?["permissions"] as? [String: Any])?["deny"] as? [String]) ?? []
    for tool in ["Edit"] {
      for file in [
        // the whole .claude folder of each folder a thread session works in (R1-8), and the owner's settings
        "/home/example/trip/.claude/**", "/home/example/trip/.claude", "/home/example/agent/.claude/**", "/home/example/garden/.claude/**",
        "/home/example/garden/.mcp.json", "/home/example/agent/.env*", "/home/example/.claude/settings.json", "/home/example/cfg/settings.local.json",
        "/home/example/cfg/.claude.json",
      ] {
        #expect(deny.contains("\(tool)(/\(file))"), "\(tool) \(file): \(deny)")
      }
    }
    // Hestia's third review on the Mac: the subagents folder too (F1), no EnterWorktree (F6), no auto mode (F2), no skill shell (F3)
    for tool in ["Edit"] {
      for dir in ["/home/example/.claude/agents/**", "/home/example/cfg/agents/**", "/home/example/cfg/skills/**", "/home/example/cfg/commands/**"] {
        #expect(deny.contains("\(tool)(/\(dir))"), "\(tool) \(dir)")
      }
    }
    #expect(deny.contains("EnterWorktree"))
    let built = jsonObject(try WorkerSpec.build(i).settingsJSON) ?? [:]
    #expect(built["disableAutoMode"] as? String == "disable")
    #expect(built["disableSkillShellExecution"] as? Bool == true)
    #expect(cmd.contains(testHook.script) && cmd.contains(testHook.python))
    // never a path guessed inside the agent folder (2026-11-11: an older agent folder has no hooks/ and the command ran nothing)
    #expect(!cmd.replacingOccurrences(of: "TALOS_APP_HOOK_CHECK_DIR='/home/example/agent'", with: "").contains("/home/example/agent"), "\(cmd)")
    // still a worker: the hook did not bring a channel, a flag or the live-bridge marker with it
    #expect(!s.args.contains("--channels") && s.env["TALOS_APP_BRIDGE"] == nil)
    #expect(s.env["TALOS_APP_WORKER_NONCE"] == "n0nce-0123456789abcdef")  // what the hook sends as proof
  }

  /// Issue 1439: Claude Code's own one-time prompts and notices stall a thread's pane (Talos cannot make a card of them), so the
  /// settings the supervisor writes carry the documented keys that keep them from appearing. Each key and where it comes from is
  /// in `WorkerSpec.quietNoticeSettings`. Nothing here may grant a permission, trust or spending.
  /// The inputs with an agent folder that exists (the approval is by real path: a folder that does not resolve is no agent folder).
  func inputsWithRealAgentFolder() throws -> (WorkerSpec.Inputs, cleanup: () -> Void) {
    let dir = NSTemporaryDirectory() + "talos-unit-\(UUID().uuidString)"
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    var i = inputs()
    i.agentDir = dir
    return (i, { try? FileManager.default.removeItem(atPath: dir) })
  }

  @Test func aWorkersSettingsSilenceClaudeCodesOwnNotices() throws {
    let (i0, cleanup) = try inputsWithRealAgentFolder()
    defer { cleanup() }
    let built = jsonObject(try WorkerSpec.build(i0).settingsJSON) ?? [:]
    #expect(built["feedbackSurveyRate"] as? Int == 0, "the session quality survey takes keystrokes in the thread's pane")
    #expect(built["spinnerTipsEnabled"] as? Bool == false)
    #expect(built["awaySummaryEnabled"] as? Bool == false)
    // the renderer offer ("Try the new fullscreen renderer?") is not made once `tui` is saved; "default" is what a pane runs today
    #expect(built["tui"] as? String == "default")
    // never a compact window: a key in this file would outrank the owner's own (the supervisor answers the question `Keep` instead)
    #expect(built["autoCompactWindow"] == nil)
    // Talos's own project MCP server is approved in advance, and no other
    #expect((built["enabledMcpjsonServers"] as? [String]) == ["talos-app"])
    #expect(built["enableAllProjectMcpServers"] == nil)
    // never the keys that would answer a consent prompt for the owner
    #expect(built["skipDangerousModePermissionPrompt"] == nil)
    #expect(built["skipAutoPermissionPrompt"] == nil)
    #expect(built["enableAllProjectMcpServers"] == nil)
    #expect(built["hasCompletedOnboarding"] == nil && built["hasTrustDialogAccepted"] == nil)
  }

  /// Review finding (HIGH): approval is by name, so a project folder's own `.mcp.json` naming `talos-app` must never be approved by it.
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

  /// Where the agent folder is written a few ways: a link to it and a trailing slash are still it; a subfolder, a parent and another case are not.
  @Test func theAgentFolderIsTheOneExactRealPathAndNothingNearIt() throws {
    let root = NSTemporaryDirectory() + "talos-unit-\(UUID().uuidString)"
    let agent = root + "/agent"
    try FileManager.default.createDirectory(atPath: agent + "/sub", withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: root) }
    try FileManager.default.createSymbolicLink(atPath: root + "/agent-link", withDestinationPath: agent)
    #expect(WorkerSpec.isAgentFolder(agent, agent))
    #expect(WorkerSpec.isAgentFolder(root + "/agent-link", agent))
    #expect(WorkerSpec.isAgentFolder(agent + "/", agent))
    #expect(!WorkerSpec.isAgentFolder(agent + "/sub", agent))
    #expect(!WorkerSpec.isAgentFolder(root, agent))
    #expect(!WorkerSpec.isAgentFolder(agent, root + "/nowhere"))
    // built: the link and the slash are approved, the subfolder is not
    func approved(_ cwd: String) throws -> [String]? {
      var i = inputs()
      i.agentDir = agent
      i.cwd = cwd
      return (jsonObject(try WorkerSpec.build(i).settingsJSON) ?? [:])["enabledMcpjsonServers"] as? [String]
    }
    #expect(try approved(root + "/agent-link") == ["talos-app"])
    #expect(try approved(agent + "/") == ["talos-app"])
    #expect(try approved(agent + "/sub") == nil)
  }

  /// Names are folded only on a volume that ignores case: on one that does not, `Agent` is not `agent`.
  @Test func aFolderKeyFoldsCaseOnlyWhereTheVolumeDoes() {
    #expect(WorkerSpec.folderKey("/home/example/Agent", caseSensitive: { _ in false }) == "/home/example/agent")
    #expect(WorkerSpec.folderKey("/home/example/Agent/", caseSensitive: { _ in true }) == "/home/example/Agent")
    #expect(WorkerSpec.folderKey("/home/example/Agent", caseSensitive: { _ in true }) != WorkerSpec.folderKey("/home/example/agent", caseSensitive: { _ in true }))
  }

  @Test func aThreadsOwnCompactSizeRidesInTheEnvAndNeverAsAKey() throws {
    var i = inputs()
    i.compactWindow = 300_000
    let built = jsonObject(try WorkerSpec.build(i).settingsJSON) ?? [:]
    #expect(built["autoCompactWindow"] == nil, "\(built)")
    #expect((built["env"] as? [String: Any])?["CLAUDE_CODE_AUTO_COMPACT_WINDOW"] as? String == "300000")
  }

  @Test func theHookJoinsTheGuardsHooksInsteadOfReplacingThem() throws {
    let guards: [String: Any] = ["PreToolUse": [["matcher": "Bash", "hooks": [["type": "command", "command": "guard"]]]]]
    let session = WorkerHook.Session(home: "/home/example", talosHome: "/home/example/.talos", threadId: "trip")
    let merged = WorkerSpec.withPermissionHook(["hooks": guards, "effortLevel": "high"], hook: testHook, session: session)
    let hooks = merged["hooks"] as? [String: Any]
    #expect(hooks?["PreToolUse"] != nil, "the guards' hook was lost")
    #expect(hooks?["PermissionRequest"] != nil)
    #expect(merged["effortLevel"] as? String == "high")
    // hooks of an unexpected shape are left alone, never overwritten
    #expect((WorkerSpec.withPermissionHook(["hooks": "nonsense"], hook: testHook, session: session)["hooks"] as? String) == "nonsense")
  }

  @Test func aWorkerNeverInheritsAnotherSessionsMarkers() throws {
    var i = inputs()
    i.baseEnv = i.baseEnv.merging(pollutedClaudeEnv) { a, _ in a }.merging(claudeKeepList) { a, _ in a }
    let s = try WorkerSpec.build(i)
    for k in pollutedClaudeEnv.keys { #expect(s.env[k] == nil, "\(k) reached the worker") }
    #expect(s.env["CLAUDE_CODE_AUTO_COMPACT_WINDOW"] == "400000")
    #expect(try !s.launchScript().contains("CLAUDE_CODE_CHILD_SESSION"))
  }

  @Test func argsCarryTheNameModelAndSession() throws {
    let fresh = try WorkerSpec.build(inputs())
    #expect(fresh.args.first == "--dangerously-skip-permissions")
    #expect(fresh.args.contains("--settings"))
    #expect(fresh.args.suffix(2) == ["--session-id", sid])
    #expect(fresh.args.contains("talos-trip"))
    #expect(!fresh.args.contains("--model"))  // inherit = main's default, never /model
    let resumed = try WorkerSpec.build(inputs(resume: true, model: "sonnet", effort: "high"))
    #expect(resumed.args.suffix(2) == ["--resume", sid])
    #expect(resumed.args.contains("--model") && resumed.args.contains("sonnet"))
    #expect(jsonObject(resumed.settingsJSON)?["effortLevel"] as? String == "high")
    #expect(resumed.tmuxSession == "t-trip")
    #expect(TmuxCommands.isValidSessionName(resumed.tmuxSession))
  }

  /// WORKER.md is the thread's own instructions, passed as the value of `--append-system-prompt`. Text that starts like a flag or a
  /// channel spec is still only that value: the thread starts, the text is all there, and no argument reads as `-p` or `server:`.
  @Test(arguments: ["-p is how this thread prints", "--channels are a topic here", "server: the build box", "plugin: notes"])
  func aWorkerFileThatStartsLikeAFlagStillStarts(text: String) throws {
    var i = inputs()
    i.preamble = text
    let s = try WorkerSpec.build(i)
    let at = try #require(s.args.firstIndex(of: "--append-system-prompt"))
    let value = s.args[at + 1]
    #expect(value.trimmingCharacters(in: .whitespacesAndNewlines) == text)
    #expect(!value.hasPrefix("-") && !value.hasPrefix("server:") && !value.hasPrefix("plugin:"), "\(value.debugDescription)")
  }

  @Test func refusesBadInputs() {
    var i = inputs()
    i.threadId = "Trip; rm"
    #expect(throws: WorkerSpec.BuildError.self) { try WorkerSpec.build(i) }
    i = inputs()
    i.sessionId = "not-a-uuid"
    #expect(throws: WorkerSpec.BuildError.self) { try WorkerSpec.build(i) }
    i = inputs(model: "--channels")
    #expect(throws: WorkerSpec.BuildError.self) { try WorkerSpec.build(i) }
    i = inputs(effort: "HIGH")
    #expect(throws: WorkerSpec.BuildError.self) { try WorkerSpec.build(i) }
    i = inputs()
    i.permissionFlag = "--channels"
    #expect(throws: WorkerSpec.BuildError.forbiddenArg("--channels")) { try WorkerSpec.build(i) }
    i = inputs()
    i.permissionFlag = "-p"
    #expect(throws: WorkerSpec.BuildError.forbiddenArg("-p")) { try WorkerSpec.build(i) }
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

  @Test func mainShapedArgvIsRecognised() {
    #expect(WorkerSpec.argvLooksLikeMain(["claude", "--channels", "plugin:telegram@claude-plugins-official"]))
    #expect(WorkerSpec.argvLooksLikeMain(["claude", "--dangerously-load-development-channels", "server:talos-app"]))
    #expect(!WorkerSpec.argvLooksLikeMain(["claude", "--name", "talos-trip", "--resume", sid]))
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

@Suite("Option C files")
struct WorkerFilesTests {
  @Test func decodesTheProtocolFixtures() throws {
    let data = try #require(FileManager.default.contents(atPath: protocolFixtures + "/workers.json"))
    let f = try #require(WorkersFile.decode(data))
    #expect(f.supervisor.workers_supported)
    #expect(f.threads["trip"]?.state == "live")
    #expect(f.threads["garden"]?.previous_ids.count == 1)
    #expect(f.threads["taxes"]?.error?.code == "resume_missing")
    // round trip keeps every field
    let again = try #require(WorkersFile.decode(try f.encoded()))
    #expect(again == f)
    let wake = try #require(FileManager.default.contents(atPath: protocolFixtures + "/wake.json"))
    let w = try #require(WakeFile.decode(wake))
    #expect(w.message_ids.count == 2 && w.action == "pointer")
  }

  @Test func refusesTornAndOddFiles() throws {
    let data = try #require(FileManager.default.contents(atPath: protocolFixtures + "/workers.json"))
    #expect(WorkersFile.decode(data.prefix(data.count / 2)) == nil)
    #expect(WorkersFile.decode(Data("{\"v\":2,\"supervisor\":{\"pid\":1,\"heartbeat_at\":\"x\"},\"threads\":{}}".utf8)) == nil)
    #expect(WakeFile.decode(Data("{\"v\":1,\"thread_id\":\"trip\",\"message_ids\":[],\"at\":\"x\"}".utf8)) == nil)
    #expect(WakeFile.decode(Data("{\"v\":1,\"thread_id\":\"Trip!\",\"message_ids\":[\"m_1\"],\"at\":\"x\"}".utf8)) == nil)
    #expect(
      WakeFile.decode(Data("{\"v\":1,\"thread_id\":\"trip\",\"message_ids\":[],\"at\":\"x\",\"action\":\"park\"}".utf8))?
        .action == "park")
  }

  @Test func dedicatedSettingsFollowTheFrontDoorRules() {
    let cfg = """
      {"default_thread":"daily","dedicated":{"enabled":true,"max_live":2},"threads":[
        {"id":"daily","kind":"fixed","session":"dedicated"},
        {"id":"general","kind":"fixed","session":"dedicated"},
        {"id":"inbox","kind":"system","session":"dedicated"},
        {"id":"old","kind":"fixed","session":"dedicated","archived":true},
        {"id":"trip","kind":"fixed","session":"dedicated","session_opts":{"model":"sonnet","idle_park_min":45,"cwd":"/home/example/trip"}},
        {"id":"garden","kind":"agent","session":"shared"}]}
      """
    let s = DedicatedSettings.parse(Data(cfg.utf8))
    #expect(s.enabled && s.maxLive == 2)
    #expect(Array(s.threads.keys) == ["trip"])
    #expect(s.threads["trip"] == ThreadSessionSettings(threadId: "trip", cwd: "/home/example/trip", model: "sonnet", idleParkMin: 45))
    #expect(DedicatedSettings.parse(Data(cfg.replacingOccurrences(of: "\"enabled\":true", with: "\"enabled\":false").utf8)) == .off)
    #expect(DedicatedSettings.parse(Data("{}".utf8)) == .off)
    #expect(DedicatedSettings.parse(Data("not json".utf8)) == .off)
  }
}

@Suite("Worker rules")
struct WorkerRulesTests {
  @Test func capParksTheLongestIdleNonBusyWorker() {
    let live = [
      WorkerPolicy.Live(threadId: "a", busy: false, lastActive: 100),
      WorkerPolicy.Live(threadId: "b", busy: false, lastActive: 50),
      WorkerPolicy.Live(threadId: "c", busy: true, lastActive: 10),
    ]
    #expect(WorkerPolicy.planStart(live: Array(live.prefix(2)), maxLive: 3) == .start)
    #expect(WorkerPolicy.planStart(live: live, maxLive: 3) == .parkThenStart("b"))
    let allBusy = live.map { WorkerPolicy.Live(threadId: $0.threadId, busy: true, lastActive: $0.lastActive) }
    #expect(WorkerPolicy.planStart(live: allBusy, maxLive: 3) == .hold)
  }

  @Test func fiveRestartsInTheWindowIsACrashLoop() {
    #expect(WorkerPolicy.crashLooping(restarts: [1, 2, 3, 4, 5], now: 10))
    #expect(!WorkerPolicy.crashLooping(restarts: [1, 2, 3, 4, 5], now: 2000))
  }

  @Test func pointerNeverDuringADialogOrRecentTyping() {
    #expect(PointerTyper.mayType(screen: .none, lastClientActivity: nil, now: 100, draftPresent: false, boxVisible: true))
    #expect(PointerTyper.mayType(screen: .none, lastClientActivity: 80, now: 100, draftPresent: false, boxVisible: true))
    #expect(!PointerTyper.mayType(screen: .none, lastClientActivity: 95, now: 100, draftPresent: false, boxVisible: true))
    for s: DialogMatcher.Screen in [.trust, .mcpConsent, .loginExpired, .bypassDisclaimer, .unknownSelection] {
      #expect(!PointerTyper.mayType(screen: s, lastClientActivity: nil, now: 100, draftPresent: false, boxVisible: true))
    }
  }

  @Test func thePointerIsOneFixedLine() {
    let t = PointerTyper.text
    #expect(t == "Talos: new message in this thread. Call read_inbound.")
    #expect(!t.contains("\n") && !t.contains("\r"))
    #expect(t.first != "/")  // never a slash command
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

  @Test func aDialogNeedsItsShapeInAWorker() {
    let quoted = ["  earlier: the test says Not logged in, then Please run /login", " > "]
    #expect(DialogMatcher.classify(quoted) == .loginExpired)
    #expect(DialogMatcher.workerScreen(quoted) == .none)
    #expect(DialogMatcher.workerScreen(["Not logged in · Please run /login"]) == .loginExpired)
    #expect(DialogMatcher.workerScreen(["we said Yes, I trust this folder earlier", " > "]) == .none)
    #expect(DialogMatcher.workerScreen([" ❯ 1. Yes, I trust this folder", "   2. No, exit"]) == .trust)
  }
}
