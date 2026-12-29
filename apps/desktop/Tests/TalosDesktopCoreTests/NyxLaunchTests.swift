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

  @Test func anUnapprovedThreadHasNoEntryAndTheToolsDenied() throws {
    let t = try tree(approved: ["garden"])
    defer { t.cleanup() }
    for p in [lockedPlan(t), lockedPlan(t, allow: nil), plainPlan(t, allow: [])] {
      #expect(try servers(p)[NyxEntry.server] == nil)
      #expect(denies(p))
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

  @Test func aHelperInAWritableFolderGivesMainNoFlagAndNoFile() throws {
    let t = try tree(approved: ["main"])
    defer { t.cleanup() }
    let l = try launch(t, writable: [t.root + "/Clone"])
    #expect(!l.args.contains { $0.hasPrefix("--mcp-config") })
    #expect(l.written[home(t) + "/guards/nyx-main.json"] == nil)
    // as on the bridge, Main's deny follows the owner's approval alone (the rule is for an agent he did not approve)
    #expect(!l.deny.contains(NyxEntry.deny))
  }
}
