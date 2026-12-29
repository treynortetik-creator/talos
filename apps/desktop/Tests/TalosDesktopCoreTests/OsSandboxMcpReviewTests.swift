import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("OS sandbox: fail closed on unreadable server configuration")
struct OsSandboxMcpReviewTests {
  static let programs = ["npx", "uvx", "bunx", "pnpx", "node", "npm", "pnpm", "yarn", "uv", "pipx", "python3", "python", "perl", "ruby", "php", "awk", "deno", "bun", "bash", "env", "serverbin", "lua"]

  func tree(_ userConfig: String = "{}") throws -> SbxTree {
    let t = try SbxTree()
    try t.talosBridge()
    try FileManager.default.createDirectory(atPath: t.root + "/TalosHome", withIntermediateDirectories: true)
    for n in Self.programs { chmod(try t.file("Bin/" + n, "#!/bin/sh\n"), 0o755) }
    try t.file("Agent/.mcp.json", """
      {"mcpServers":{"talos-app":{"command":"\(t.root)/Bun/bin/bun","args":["--no-env-file","--config=\(t.root)/Clone/apps/bridge/bunfig.toml","\(t.root)/Clone/apps/bridge/src/server.ts"],"env":{"TALOS_APP_HOME":"\(t.root)/TalosHome","TALOS_AGENT_DIR":"\(t.root)/Agent"}}}}
      """)
    try t.file("UserHome/.claude.json", userConfig.replacingOccurrences(of: "{ROOT}", with: t.root))
    return t
  }

  func env(_ t: SbxTree) -> [String: String] { ["PATH": t.root + "/Bin", "HOME": t.root + "/UserHome"] }

  func plan(_ t: SbxTree, folder: String? = nil, folders: [String]? = nil, writable: [String] = []) -> OsSandboxMcp.ThreadPlanned {
    OsSandboxMcp.planThread(
      .init(
        context: .init(talosHome: t.root + "/TalosHome", userHome: t.root + "/UserHome", folder: folder ?? t.agent, env: env(t), writableRoots: writable, folders: folders),
        agentDir: t.agent, claudeDir: t.root + "/UserHome/.claude", threadId: "T1", allow: nil, loadsProject: true, trusted: t.trusted, managedDir: nil),
      dry: true)
  }

  func planMain(_ t: SbxTree, writable: [String] = []) -> OsSandboxMcp.Planned {
    OsSandboxMcp.planMain(
      .init(
        context: .init(talosHome: t.root + "/TalosHome", userHome: t.root + "/UserHome", folder: t.agent, env: env(t), writableRoots: writable),
        claudeDir: t.root + "/UserHome/.claude", trusted: t.trusted, managedDir: nil),
      dry: true)
  }

  func names(_ r: OsSandboxMcp.ThreadPlanned) throws -> (kept: Set<String>, left: [String]) {
    guard case .plan(let p) = r else { throw Refused(line: "\(r)") }
    let o = try #require(try JSONSerialization.jsonObject(with: p.configJSON) as? [String: Any])
    return (Set((o["mcpServers"] as? [String: Any] ?? [:]).keys), p.leftOut.map(\.name).sorted())
  }

  struct Refused: Error { let line: String }

  @Test func aDefaultThatHoldsADollarIsRefusedAndNeverFilledIn() {
    typealias H = OsSandboxMcpHarden
    guard case .why = H.expandVars("${A:-$B}", env: ["A": "set", "B": "x"]) else { Issue.record("filled"); return }
    guard case .why = H.expandVars("${NOPE}", env: [:]) else { Issue.record("filled"); return }
    guard case .value(let c) = H.expandVars("${A:-}/${B:-d}", env: ["A": "a"]) else { Issue.record("refused"); return }
    #expect(c == "a/d")
  }

  @Test func aBrokenConfigCannotBeTreatedAsNoWritableFolders() throws {
    let t = try tree()
    defer { t.cleanup() }
    try t.file("TalosHome/config.json", "{ nope")
    guard case .refused = planMain(t) else { Issue.record("Started with unreadable config"); return }
  }

  /// #2038: a live session's locked file that is there but cannot be parsed or read refuses the start; one that is not there (its session ended) is skipped.
  @Test func aLockedFileThatIsThereButCannotBeReadRefusesTheThreadStartAndOneThatIsGoneIsSkipped() throws {
    let t = try tree()
    defer { t.cleanup() }
    try t.file("Free/keep", "x")
    let free = t.root + "/Free"
    let main = t.root + "/TalosHome/guards/main-mcp.json"
    try t.file("TalosHome/guards/main-mcp.json", "{ nope")
    guard case .refused = plan(t, folder: free, folders: [free]) else { Issue.record("Skipped unreadable Main file"); return }
    // a configured thread's file
    try FileManager.default.removeItem(atPath: main)
    try t.file("TalosHome/config.json", #"{"threads":[{"id":"other"}]}"#)
    try t.file("TalosHome/guards/worker-mcp/other.json", "{ nope")
    guard case .refused = plan(t, folder: free, folders: [free]) else { Issue.record("a thread's unparseable file was skipped"); return }
    // files that are gone are skipped
    try FileManager.default.removeItem(atPath: t.root + "/TalosHome/guards/worker-mcp/other.json")
    #expect(try names(plan(t, folder: free, folders: [free])).kept.contains("talos-app"))
  }

  /// A locked Main without guards refuses before the sandbox is built; with the lock off it starts as before.
  @Test func aLockedMainWithoutGuardsRefuses() {
    let home = "/home/alex/.talos"
    let r = GuardsSettings.applyingToMain(
      to: ["--model", "x"], talosHome: home, sandbox: { Issue.record("the sandbox was built without the guards"); return .refused("built") }, read: { _ in nil },
      write: { _, _ in Issue.record("nothing is written") })
    #expect(r.refusal != nil)
    #expect(r.args == ["--model", "x"])
    let off = GuardsSettings.applyingToMain(to: ["--model", "x"], talosHome: home, read: { _ in nil }, write: { _, _ in })
    #expect(off.refusal == nil && off.args.first == "--settings", "the lock off: as it was")
  }

  /// Under the lock Main's file tools cannot edit `.claude.json`, `.config.json` or `settings.json` of the user home, the config folder or the config home.
  @Test func underTheLockMainCannotEditTheFilesItsServersAreReadFrom() throws {
    let rules = OsSandboxMcp.lockedMainDenyRules(userHome: "/home/alex", claudeDir: "/home/alex/cfg", configHome: "/home/alex/cfg")
    for f in ["/home/alex/.claude.json", "/home/alex/cfg/.claude.json", "/home/alex/cfg/.config.json", "/home/alex/.claude/.config.json", "/home/alex/cfg/settings.json", "/home/alex/.claude/settings.json"] {
      // Claude Code's Edit rule covers every file-editing tool
      #expect(rules.contains("Edit(/\(f))"), "Edit \(f)")
    }
    #expect(rules == Array(Set(rules)).sorted { rules.firstIndex(of: $0)! < rules.firstIndex(of: $1)! }, "no rule twice")
    // they ride into the one launch file with the guards' own rules, and the owner's are kept
    let guards = #"{"hooks":{},"permissions":{"deny":["Edit(/x)"]}}"#
    let home = "/home/alex/.talos"
    var wrote: Data?
    let r = GuardsSettings.applyingToMain(
      to: [], talosHome: home,
      sandbox: { .ready(try! OsSandbox.settings(.init(talosHome: "/tmp", userHome: "/tmp", folder: "/tmp", claudeDir: "/tmp", gitConfigCount: 0, ownerExcludes: []))) },
      mcp: { _ in .ready(flags: ["--strict-mcp-config"], args: [], deny: rules) },
      read: { $0 == GuardsSettings.path(talosHome: home) ? Data(guards.utf8) : nil }, write: { d, _ in wrote = d })
    _ = r
    let deny = (SettingsJSON.object(try #require(wrote))?["permissions"] as? [String: Any])?["deny"] as? [String]
    #expect(deny?.first == "Edit(/x)" && Set(rules).isSubset(of: Set(deny ?? [])), "\(String(describing: deny))")
  }
}
