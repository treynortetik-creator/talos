import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

@Suite("Worker twins core")
struct WorkerTwinsCoreTests {
  func tree(agentEntry: [String: Any] = [:]) throws -> FenceTree {
    let t = try FenceTree()
    try t.write(t.agentDir + "/.mcp.json", ["mcpServers": ["talos-app": ["command": "bun"], "agent-only": ["command": "agent-mcp"]]])
    var global: [String: Any] = ["mcpServers": ["github": ["command": "gh-mcp"], "notes": ["command": "notes-mcp"]]]
    if !agentEntry.isEmpty { global["projects"] = [t.agentDir: agentEntry] }
    try t.write(t.home + "/.claude.json", global)
    return t
  }

  func mainNames(_ t: FenceTree) -> Set<String> { WorkerMcp.visibleNames(cwd: t.agentDir, home: t.home, claudeDir: t.claudeDir) }

  // MARK: 1. main's MCP ceiling

  @Test func aWorkerCannotListAServerMainHasSwitchedOff() throws {
    let t = try tree(agentEntry: ["disabledMcpServers": ["github"]])
    defer { t.cleanup() }
    let plan = try #require(t.plan(["github"]))
    #expect(plan.allowed == ["github"])
    let denial = escalation { _ = try WorkerSpec.build(fenceInputs(t, mcp: plan, mainMcp: mainNames(t))) }
    #expect(denial?.axis == .mcp, "\(String(describing: denial))")
    // control: with the server on for main, the same list starts
    try t.write(t.home + "/.claude.json", ["mcpServers": ["github": ["command": "gh-mcp"]]])
    #expect(escalation { _ = try WorkerSpec.build(fenceInputs(t, mcp: plan, mainMcp: mainNames(t))) } == nil)
  }

  @Test func theAgentFoldersOwnMcpJsonCountsOnlyOnceApproved() throws {
    let t = try tree()
    defer { t.cleanup() }
    #expect(!mainNames(t).contains("agent-only"), "not approved: main cannot use it")
    #expect(mainNames(t).contains("talos-app"), "talos-app is always there")
    try t.write(
      t.home + "/.claude.json", ["mcpServers": ["github": ["command": "gh-mcp"]], "projects": [t.agentDir: ["enabledMcpjsonServers": ["agent-only"]]]])
    #expect(mainNames(t).contains("agent-only"))
    // a rejection beats an approval
    try t.write(
      t.home + "/.claude.json",
      ["projects": [t.agentDir: ["enabledMcpjsonServers": ["agent-only"], "disabledMcpjsonServers": ["agent-only"]]]])
    #expect(!mainNames(t).contains("agent-only"))
  }

  // MARK: 2. the one global config file

  @Test func withAConfigFolderOfItsOwnOnlyItsClaudeJsonIsRead() throws {
    let t = try tree()
    defer { t.cleanup() }
    let custom = t.root + "/cc-config"
    try t.write(custom + "/.claude.json", ["mcpServers": ["custom": ["command": "c-mcp"]]])
    #expect(WorkerMcp.globalConfigFiles(home: t.home, claudeDir: custom) == [custom + "/.claude.json"])
    let names = Set(WorkerMcp.entries(cwd: t.cwd, home: t.home, claudeDir: custom).keys)
    #expect(names.contains("custom") && !names.contains("github"), "\(names)")
  }

  // MARK: 4. no `talos-app post` from a thread's shell

  @Test func everyWorkersSettingsDenyTalosAppPostAndItsPlainSpellings() throws {
    let t = try tree()
    defer { t.cleanup() }
    let deny = denyList(try WorkerSpec.build(fenceInputs(t)))
    for rule in ["Bash(talos-app post:*)", "Bash(*talos-app post*)", "Bash(*cli.ts post*)"] { #expect(deny.contains(rule), "\(rule)") }
    // best effort, so not part of the checked fence: settings without them still pass the fence check
    let fenceOnly = try #require(WorkerFence.applying([:], talosHome: t.talosHome))
    let text = String(decoding: try JSONSerialization.data(withJSONObject: fenceOnly), as: UTF8.self)
    #expect(WorkerFence.missing(settingsJSON: text, talosHome: t.talosHome).isEmpty)
  }

  // MARK: 5. a session option that cannot be read

  @Test func anUnreadFieldRestartsNothingButANarrowedListStillDoes() {
    let launched = WorkersFile.Launched(cwd: "/home/alex/proj", model: "sonnet", effort: "high", mcp_allow: nil)
    // what a garbled session_opts reads as: the default folder, model and effort, and the empty list
    let folderUnknown = LaunchChange.Signature(cwd: nil, model: "inherit", effort: nil, mcpAllow: nil)
    #expect(LaunchChange.compare(launched: launched, wanted: folderUnknown, unread: ["session_opts"]) == .none)
    let narrowed = LaunchChange.Signature(cwd: nil, model: "inherit", effort: nil, mcpAllow: [])
    #expect(
      LaunchChange.compare(launched: launched, wanted: narrowed, unread: ["session_opts"]) == .restart(wanted: narrowed, changed: ["mcp_allow"]),
      "never a fresh conversation in the default folder")
    // one field: only that one is left out
    let oneField = LaunchChange.Signature(cwd: "/home/alex/proj", model: "inherit", effort: "low", mcpAllow: nil)
    #expect(LaunchChange.compare(launched: launched, wanted: oneField, unread: ["model"]) == .restart(wanted: oneField, changed: ["effort"]))
    // control: a default that CAN be read is the owner's setting
    let agent = LaunchChange.Signature(cwd: "/home/alex/agent", model: "sonnet", effort: "high", mcpAllow: nil)
    #expect(LaunchChange.compare(launched: launched, wanted: agent) == .fresh(wanted: agent))
  }

  // MARK: 6. a config.threads entry that is not a thread

  @Test func aParentLeftOutMakesItsSubThreadsOrphansWhichFailClosed() throws {
    let cfg = """
      {"dedicated":{"enabled":true},"threads":["was the parent",
      {"id":"sub","kind":"fixed","session":"dedicated","parent_id":"par","session_opts":{"cwd":"/home/alex/par/s","mcp_allow":["github"]}},
      {"id":"bare","kind":"fixed","session":"dedicated","parent_id":"par","session_opts":{"cwd":"/home/alex/par/b"}}]}
      """
    let s = try #require(DedicatedSettings.readable(Data(cfg.utf8)))
    #expect(s.droppedEntries == [1])
    #expect(s.threads["sub"]?.sub?.refusal?.contains("the parent thread is not there anymore") == true)
    #expect(s.threads["bare"]?.mcpAllow == [], "no list of its own and no parent: the empty list, never none")
  }
}

@Suite("Worker twins core: a narrowed Main")
struct WorkerTwinsNarrowedCoreTests {
  @Test func aWorkersSpecCarriesNoneOfTheSwitchesOrFlags() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    try t.write(t.agentDir + "/.mcp.json", ["mcpServers": ["talos-app": ["command": "bun"]]])
    var i = fenceInputs(t, mainArgs: ["--dangerously-skip-permissions"] + MainNarrowed.flags)
    for name in MainNarrowed.variables { i.baseEnv[name] = "1" }
    let spec = try WorkerSpec.build(i)
    for name in MainNarrowed.variables { #expect(spec.env[name] == nil, "\(name)") }
    for flag in MainNarrowed.flags { #expect(!spec.args.contains(flag), "\(flag)") }
  }
}
