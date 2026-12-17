import Foundation
import Testing
@testable import TalosDesktopCore

/// What a launch gets for an agent the owner approved for Nyx (the Mac's twin of apps/bridge/test/nyx-agents-launch.test.ts): the `talos-nyx`
/// entry in Main's locked file, Main's extra config with the lock off, a thread's plan, and the two read tools allowed. An agent that is not
/// approved gets none of it and has the tools denied; no list or proposal can add the entry. Throwaway trees only; nothing is started.
@Suite("Nyx on agents: launches")
struct NyxLaunchTests {
  static let url = "https://nyx.example.com/"

  /// A tree with a recorded bridge and bun, a Talos home with a saved address, and the agent folder's `talos-app` entry.
  func tree(approved: [String] = [], spaced: Bool = false) throws -> SbxTree {
    let t = try SbxTree(spaced: spaced)
    try t.talosBridge()
    try FileManager.default.createDirectory(atPath: t.root + "/TalosHome", withIntermediateDirectories: true)
    try t.file("TalosHome/config.json", #"{"memory":{"nyx_url":"\#(Self.url)"}}"#)
    try approve(t, approved)
    try t.file(
      "Agent/.mcp.json",
      """
      {"mcpServers":{"talos-app":{"command":"\(t.root)/Bun/bin/bun","args":["--no-env-file","--config=\(t.root)/Clone/apps/bridge/bunfig.toml","\(t.root)/Clone/apps/bridge/src/server.ts"],"env":{"TALOS_APP_HOME":"\(t.root)/TalosHome","TALOS_AGENT_DIR":"\(t.root)/Agent"}}}}
      """)
    try t.file("UserHome/.claude.json", "{}")
    return t
  }

  func approve(_ t: SbxTree, _ agents: [String]) throws {
    try NyxEntryTests.approve(t.root + "/TalosHome", agents)
  }

  func home(_ t: SbxTree) -> String { t.root + "/TalosHome" }
  /// The bridge and bun sit in a temp folder here: a session can write only where a test says (the default, the shared temp folders, would refuse them).
  func nyxEnv(_ t: SbxTree, writable: [String] = []) -> NyxEntry.Env { .init(trusted: t.trusted, writable: writable) }

  func lockedPlan(_ t: SbxTree, allow: [String]? = [], writable: [String] = [], thread: String = "trip") -> WorkerMcp.Plan? {
    let i = OsSandboxMcp.ThreadInput(
      context: .init(
        talosHome: home(t), userHome: t.root + "/UserHome", folder: t.agent, env: ["PATH": t.root + "/Bin", "HOME": t.root + "/UserHome"],
        writableRoots: writable),
      agentDir: t.agent, claudeDir: t.root + "/UserHome/.claude", threadId: thread, allow: allow, loadsProject: true, trusted: t.trusted, managedDir: nil)
    guard case .plan(let p) = OsSandboxMcp.planThread(i, dry: true) else { return nil }
    return p
  }

  func plainPlan(_ t: SbxTree, allow: [String], writable: [String] = []) -> WorkerMcp.Plan? {
    WorkerMcp.plan(
      allow: allow, agentDir: t.agent, cwd: t.agent, home: t.root + "/UserHome", claudeDir: t.root + "/UserHome/.claude", talosHome: home(t),
      threadId: "trip", nyx: nyxEnv(t, writable: writable))
  }

  func servers(_ p: WorkerMcp.Plan?) throws -> [String: [String: Any]] {
    let plan = try #require(p)
    let o = try #require(try JSONSerialization.jsonObject(with: plan.configJSON) as? [String: Any])
    return try #require(o["mcpServers"] as? [String: [String: Any]])
  }

  func denies(_ p: WorkerMcp.Plan?) -> Bool { p?.denyRules.contains(NyxEntry.deny) == true }

  // MARK: the allow rules

  @Test func theAllowRulesFollowTheApprovalAfterTheStoredOnes() throws {
    let t = try tree(approved: ["trip", "main"])
    defer { t.cleanup() }
    #expect(WorkerAlwaysRules.rules(talosHome: home(t), threadId: "trip") == NyxEntry.allow)
    #expect(WorkerAlwaysRules.rules(talosHome: home(t), threadId: "garden") == [])
    #expect(WorkerAlwaysRules.rules(talosHome: home(t), threadId: "main") == [])
    #expect(WorkerAlwaysRules.mainRules(talosHome: home(t)) == NyxEntry.allow)
    try approve(t, [])
    #expect(WorkerAlwaysRules.rules(talosHome: home(t), threadId: "trip") == [])
    #expect(WorkerAlwaysRules.mainRules(talosHome: home(t)) == [])
  }

  @Test func aRuleAlreadyStoredIsNotRepeatedAndTheStoredOnesComeFirst() throws {
    let t = try tree(approved: ["trip"])
    defer { t.cleanup() }
    let all = NyxEntry.allow
    #expect(WorkerAlwaysRules.withNyx(["Bash(ls)", all[0]], talosHome: home(t), scope: "trip") == ["Bash(ls)", all[0], all[1]])
    #expect(WorkerAlwaysRules.withNyx([], talosHome: home(t), scope: "trip") == all)
  }

  // MARK: a thread's plan

  @Test func aLockedThreadPlanHasTheEntryThroughTheLauncherAndNoDeny() throws {
    let t = try tree(approved: ["trip"])
    defer { t.cleanup() }
    let p = try #require(lockedPlan(t))
    let e = try #require(try servers(p)[NyxEntry.server])
    #expect(e["type"] as? String == "http" && e["url"] as? String == "https://nyx.example.com/mcp")
    let words = try #require(e["headersHelper"] as? String)
    #expect(words.hasPrefix("\(home(t))/guards/mcp-launch.sh / -- \(t.root)/Bun/bin/bun --no-env-file "), "\(words)")
    #expect(words.hasSuffix("--agent trip"))
    #expect(!String(decoding: p.configJSON, as: UTF8.self).lowercased().contains("bearer"))
    #expect(!p.denyRules.contains(NyxEntry.deny))
  }

  /// The whole tree sits under a folder with a space (`Fx ROOT`): the Talos home, the bun, the bridge and the launcher all have one.
  @Test func aLockedThreadPlanInASpacedTreeQuotesEveryWordAndHasNoDeny() throws {
    let t = try tree(approved: ["trip"], spaced: true)
    defer { t.cleanup() }
    let p = try #require(lockedPlan(t))
    let e = try #require(try servers(p)[NyxEntry.server])
    let words = try #require(e["headersHelper"] as? String)
    #expect(words.hasPrefix("'\(home(t))/guards/mcp-launch.sh' / -- '\(t.root)/Bun/bin/bun' --no-env-file "), "\(words)")
    #expect(words.hasSuffix(" --home '\(home(t))' --agent trip"), "\(words)")
    #expect(ShellLine.split(words)?.contains(home(t)) == true)
    #expect(!denies(p))
  }

  @Test func anUnlockedThreadPlanInASpacedTreeHasTheEntry() throws {
    let t = try tree(approved: ["trip"], spaced: true)
    defer { t.cleanup() }
    let p = plainPlan(t, allow: [])
    let words = try #require(try servers(p)[NyxEntry.server]?["headersHelper"] as? String)
    #expect(words.hasPrefix("'\(t.root)/Bun/bin/bun' --no-env-file '--config=\(t.root)/Clone/apps/bridge/bunfig.toml' "), "\(words)")
    #expect(ShellLine.split(words).map { Array($0.suffix(4)) } == ["--home", home(t), "--agent", "trip"])
    #expect(!denies(p))
  }

  @Test func mainsLockedFileInASpacedTreeHasTheEntry() throws {
    let t = try tree(approved: ["main"], spaced: true)
    defer { t.cleanup() }
    let words = try #require(mainFile(t)?[NyxEntry.server]?["headersHelper"] as? String)
    #expect(words.hasPrefix("'\(home(t))/guards/mcp-launch.sh' / -- "), "\(words)")
    #expect(ShellLine.split(words)?.contains(home(t)) == true)
  }

  @Test func anUnapprovedThreadHasNoEntryAndTheToolsDenied() throws {
    let t = try tree(approved: ["garden"])
    defer { t.cleanup() }
    for p in [lockedPlan(t), lockedPlan(t, allow: nil), plainPlan(t, allow: [])] {
      #expect(try servers(p)[NyxEntry.server] == nil)
      #expect(denies(p))
    }
  }

  @Test func anUnlockedThreadPlanHasTheEntryWithoutTheLauncher() throws {
    let t = try tree(approved: ["trip"])
    defer { t.cleanup() }
    let p = plainPlan(t, allow: [])
    let e = try #require(try servers(p)[NyxEntry.server])
    #expect((e["headersHelper"] as? String)?.hasPrefix("\(t.root)/Bun/bin/bun --no-env-file ") == true)
    #expect((e["headersHelper"] as? String)?.hasSuffix("--agent trip") == true)
    #expect(!denies(p))
  }

  @Test func aProposedListNamingTalosNyxAddsNothing() throws {
    let t = try tree()
    defer { t.cleanup() }
    for p in [plainPlan(t, allow: [NyxEntry.server]), lockedPlan(t, allow: [NyxEntry.server])] {
      let plan = try #require(p)
      #expect(try servers(plan)[NyxEntry.server] == nil)
      #expect(plan.missing.contains(NyxEntry.server) || plan.refused.contains(NyxEntry.server) || plan.leftOut.contains { $0.name == NyxEntry.server })
      #expect(!plan.allowed.contains(NyxEntry.server))
      #expect(plan.denyRules.contains(NyxEntry.deny))
    }
  }

  @Test func removingTheApprovalTakesEverythingOutAgain() throws {
    let t = try tree(approved: ["trip"])
    defer { t.cleanup() }
    #expect(try servers(lockedPlan(t))[NyxEntry.server] != nil)
    try approve(t, [])
    let p = lockedPlan(t)
    #expect(try servers(p)[NyxEntry.server] == nil)
    #expect(denies(p))
    #expect(WorkerAlwaysRules.rules(talosHome: home(t), threadId: "trip") == [])
  }

  @Test func aBunInTempOrAHelperInAWritableFolderGivesNoEntry() throws {
    let t = try tree(approved: ["trip"])
    defer { t.cleanup() }
    // the folder a session writes holds the bridge: the helper would run from there
    let p = lockedPlan(t, writable: [t.root + "/Clone"])
    #expect(try servers(p)[NyxEntry.server] == nil)
    #expect(denies(p))
    var inTemp = t.trusted
    inTemp?.bunInTemp = true
    let q = WorkerMcp.plan(
      allow: [], agentDir: t.agent, cwd: t.agent, home: t.root + "/UserHome", claudeDir: t.root + "/UserHome/.claude", talosHome: home(t),
      threadId: "trip", nyx: .init(trusted: inTemp, writable: []))
    #expect(try servers(q)[NyxEntry.server] == nil)
    #expect(denies(q))
  }

  // MARK: Main, the lock on

  func mainFile(_ t: SbxTree, writable: [String] = []) -> [String: [String: Any]]? {
    let r = OsSandboxMcp.planMain(
      .init(
        context: .init(talosHome: home(t), userHome: t.root + "/UserHome", folder: t.agent, env: ["PATH": t.root + "/Bin", "HOME": t.root + "/UserHome"], writableRoots: writable),
        claudeDir: t.root + "/UserHome/.claude", trusted: t.trusted, managedDir: nil),
      dry: true)
    guard case .plan(let p) = r, let o = try? JSONSerialization.jsonObject(with: p.configJSON) as? [String: Any] else { return nil }
    return o["mcpServers"] as? [String: [String: Any]]
  }

  @Test func mainsLockedFileHasTheEntryOnlyWhenApproved() throws {
    let t = try tree()
    defer { t.cleanup() }
    #expect(mainFile(t)?[NyxEntry.server] == nil && mainFile(t) != nil)
    try approve(t, ["main"])
    let e = try #require(mainFile(t)?[NyxEntry.server])
    let words = try #require(e["headersHelper"] as? String)
    #expect(words.hasPrefix("\(home(t))/guards/mcp-launch.sh / -- "), "\(words)")
    #expect(words.hasSuffix("--agent main"))
    #expect(!String(describing: e).lowercased().contains("bearer"))
    try approve(t, [])
    #expect(mainFile(t)?[NyxEntry.server] == nil && mainFile(t) != nil)
  }

  // MARK: Main's launch file and flags

  struct Launched {
    var args: [String]
    var written: [String: Data]
    var deny: [String]
    var allow: [String]
  }

  /// `applyingToMain` with the guards installed (or not), a lock (a made-up sandbox) or not, and every write kept.
  func launch(_ t: SbxTree, guards: Bool = true, locked: Bool = false, writable: [String] = []) throws -> Launched {
    var written: [String: Data] = [:]
    let g = #"{"hooks":{},"permissions":{"deny":["Edit(/x)"]}}"#
    let r = GuardsSettings.applyingToMain(
      to: ["--x"], talosHome: home(t),
      sandbox: locked ? { .ready(try! OsSandbox.settings(.init(talosHome: "/tmp", userHome: "/tmp", folder: "/tmp", claudeDir: "/tmp", gitConfigCount: 0, ownerExcludes: []))) } : nil,
      mcp: locked ? { _ in .ready(flags: ["--strict-mcp-config", "--mcp-config=/x/main-mcp.json"], args: ["--x"], deny: ["Edit(/lock)"]) } : nil,
      read: { $0 == GuardsSettings.path(talosHome: self.home(t)) && guards ? Data(g.utf8) : nil },
      write: { written[$1] = $0 }, nyx: nyxEnv(t, writable: writable))
    #expect(r.refusal == nil, "\(String(describing: r.refusal))")
    let settings = try #require(guards ? written[GuardsSettings.mainLaunchPath(talosHome: home(t))] : Data(r.args[1].utf8))
    let perms = SettingsJSON.object(settings)?["permissions"] as? [String: Any]
    return Launched(args: r.args, written: written, deny: perms?["deny"] as? [String] ?? [], allow: perms?["allow"] as? [String] ?? [])
  }

  @Test func theLockOffAddsOneNonStrictMcpConfigAndAFileHoldingOnlyTalosNyx() throws {
    let t = try tree(approved: ["main"])
    defer { t.cleanup() }
    let file = home(t) + "/guards/nyx-main.json"
    let l = try launch(t)
    #expect(l.args == ["--settings", GuardsSettings.mainLaunchPath(talosHome: home(t)), "--mcp-config=\(file)", "--x"], "\(l.args)")
    #expect(!l.args.contains("--strict-mcp-config"))
    let fileData = try #require(l.written[file])
    let f = try #require(SettingsJSON.object(fileData)?["mcpServers"] as? [String: Any])
    #expect(Array(f.keys) == [NyxEntry.server])
    #expect(((f[NyxEntry.server] as? [String: Any])?["headersHelper"] as? String)?.hasSuffix("--agent main") == true)
    #expect(((f[NyxEntry.server] as? [String: Any])?["headersHelper"] as? String)?.contains("mcp-launch.sh") == false)
    #expect(l.allow.contains(NyxEntry.allow[0]) && l.allow.contains(NyxEntry.allow[1]))
    #expect(!l.deny.contains(NyxEntry.deny))
  }

  @Test func theSameFlagRidesWhenNoGuardsAreInstalled() throws {
    let t = try tree(approved: ["main"])
    defer { t.cleanup() }
    let file = home(t) + "/guards/nyx-main.json"
    let l = try launch(t, guards: false)
    #expect(l.args.count == 4 && l.args[0] == "--settings" && Array(l.args[2...]) == ["--mcp-config=\(file)", "--x"], "\(l.args)")
    #expect(l.written[file] != nil)
  }

  @Test func notApprovedGetsNoFlagNoFileAndTheDenyAfterTheLocksOwn() throws {
    let t = try tree()
    defer { t.cleanup() }
    let l = try launch(t)
    #expect(!l.args.contains { $0.hasPrefix("--mcp-config") })
    #expect(l.written[home(t) + "/guards/nyx-main.json"] == nil)
    #expect(l.deny == ["Edit(/x)", NyxEntry.deny])
    #expect(!l.allow.contains(NyxEntry.allow[0]))
    let locked = try launch(t, locked: true)
    #expect(locked.deny == ["Edit(/x)", "Edit(/lock)", NyxEntry.deny])
  }

  @Test func withTheLockOnTheEntryIsInTheLockedFileNotInAnExtraOne() throws {
    let t = try tree(approved: ["main"])
    defer { t.cleanup() }
    let l = try launch(t, locked: true)
    #expect(l.args.filter { $0.hasPrefix("--mcp-config") } == ["--mcp-config=/x/main-mcp.json"], "\(l.args)")
    #expect(l.written[home(t) + "/guards/nyx-main.json"] == nil)
    #expect(!l.deny.contains(NyxEntry.deny))
  }

  @Test func removingMainsApprovalTakesTheFlagOutAgain() throws {
    let t = try tree(approved: ["main"])
    defer { t.cleanup() }
    #expect(try launch(t).args.contains("--mcp-config=\(home(t))/guards/nyx-main.json"))
    try approve(t, [])
    let l = try launch(t)
    #expect(!l.args.contains { $0.hasPrefix("--mcp-config") })
    #expect(l.deny.contains(NyxEntry.deny))
  }

  @Test func aHelperInAWritableFolderGivesMainNoFlagAndNoFile() throws {
    let t = try tree(approved: ["main"])
    defer { t.cleanup() }
    let l = try launch(t, writable: [t.root + "/Clone"])
    #expect(!l.args.contains { $0.hasPrefix("--mcp-config") })
    #expect(l.written[home(t) + "/guards/nyx-main.json"] == nil)
    // as on the bridge, Main's deny follows the owner's approval alone (the rule is for an agent he did not approve)
    #expect(!l.deny.contains(NyxEntry.deny))
  }

  // MARK: workers.json

  @Test func theFlagReadsFalseWhenAbsentAndIsWrittenOnlyWhenTrue() throws {
    let base = #"{"pid":7,"heartbeat_at":"2026-10-30T00:00:00.000Z","workers_supported":true,"main_pane_pid":0"#
    let plain = try JSONDecoder().decode(WorkersFile.Supervisor.self, from: Data((base + "}").utf8))
    #expect(!plain.nyx_agents)
    let wrong = try JSONDecoder().decode(WorkersFile.Supervisor.self, from: Data((base + #","nyx_agents":"yes"}"#).utf8))
    #expect(!wrong.nyx_agents)
    let on = try JSONDecoder().decode(WorkersFile.Supervisor.self, from: Data((base + #","nyx_agents":true}"#).utf8))
    #expect(on.nyx_agents)
    let out = try #require(try JSONSerialization.jsonObject(with: try JSONEncoder().encode(on)) as? [String: Any])
    #expect(out["nyx_agents"] as? Bool == true)
    let off = try #require(try JSONSerialization.jsonObject(with: try JSONEncoder().encode(plain)) as? [String: Any])
    #expect(off["nyx_agents"] == nil)
  }
}
