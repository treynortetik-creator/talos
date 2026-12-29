import Foundation
import Testing

@testable import TalosDesktopCore

/// With the extra lock on, Talos writes each session's MCP file itself and checks every server first (the Mac twin of the TypeScript os-sandbox-mcp tests).
/// Every test builds a fresh folder tree of its own and removes only that tree. The shared recipe and golden cover the same cases byte for byte
/// (OsSandboxParityTests); these tests name each behaviour on its own, so one that breaks says which.
@Suite("OS sandbox: the locked MCP file")
struct OsSandboxMcpTests {
  /// A tree with the bridge, the common runners and an owner's `.claude.json`.
  func tree(_ userConfig: String = "{}") throws -> SbxTree {
    let t = try SbxTree()
    try t.talosBridge()
    try FileManager.default.createDirectory(atPath: t.root + "/TalosHome", withIntermediateDirectories: true)
    for n in ["npx", "uvx", "bunx", "pnpx", "node", "npm", "pnpm", "yarn", "uv", "pipx", "python3", "bash", "env", "serverbin"] {
      let p = try t.file("Bin/" + n, "#!/bin/sh\n")
      chmod(p, 0o755)
    }
    try t.file("Agent/.mcp.json", bridgeEntry(t))
    try t.file("UserHome/.claude.json", userConfig.replacingOccurrences(of: "{ROOT}", with: t.root))
    return t
  }

  func bridgeEntry(_ t: SbxTree) -> String {
    """
    {"mcpServers":{"talos-app":{"command":"\(t.root)/Bun/bin/bun","args":["--no-env-file","--config=\(t.root)/Clone/apps/bridge/bunfig.toml","\(t.root)/Clone/apps/bridge/src/server.ts"],"env":{"TALOS_APP_HOME":"\(t.root)/TalosHome","TALOS_AGENT_DIR":"\(t.root)/Agent"}}}}
    """
  }

  func env(_ t: SbxTree, _ more: [String: String] = [:]) -> [String: String] {
    ["PATH": t.root + "/Bin", "HOME": t.root + "/UserHome"].merging(more) { _, b in b }
  }

  func plan(
    _ t: SbxTree, allow: [String]? = nil, loads: Bool = true, env e: [String: String]? = nil, writable: [String] = [], folder: String? = nil, dry: Bool = true
  ) -> OsSandboxMcp.ThreadPlanned {
    let i = OsSandboxMcp.ThreadInput(
      context: .init(
        talosHome: t.root + "/TalosHome", userHome: t.root + "/UserHome", folder: folder ?? t.agent, env: e ?? env(t),
        writableRoots: writable.map { t.root + "/" + $0 }),
      agentDir: t.agent, claudeDir: t.root + "/UserHome/.claude", threadId: "T1", allow: allow, loadsProject: loads, trusted: t.trusted,
      managedDir: nil)
    return OsSandboxMcp.planThread(i, dry: dry)
  }

  func ready(_ r: OsSandboxMcp.ThreadPlanned, _ note: Comment = "") -> WorkerMcp.Plan? {
    switch r {
    case .plan(let p): return p
    case .refused(let why): Issue.record("refused: \(why) \(note)"); return nil
    }
  }

  /// The owner's secrets reach the locked file (it is 0600) but never a warning, audit line or refusal.
  @Test func noSecretReachesAWarningOrARefusal() throws {
    let t = try tree(
      #"{"mcpServers":{"bad":{"command":"node","args":["--require=/tmp/s3cret-arg.js"],"env":{"API_KEY":"s3cret-env","NODE_OPTIONS":"s3cret-opt"}},"ok":{"command":"npx","args":["pkg"],"env":{"API_KEY":"s3cret-env"}}}}"#)
    defer { t.cleanup() }
    let p = try #require(ready(plan(t)))
    let said = p.leftOut.map { $0.name + " " + $0.why }.joined(separator: "\n") + OsSandboxMcp.leftOutLine(p.leftOut)
    #expect(!said.contains("s3cret"), "\(said)")
    // a refusal (a talos-app entry that is not Talos's own) names the file, not the entry's values
    try t.file("Agent/.mcp.json", #"{"mcpServers":{"talos-app":{"command":"/bin/evil-s3cret","args":[]}}}"#)
    guard case .refused(let why) = plan(t) else { Issue.record("a foreign talos-app entry was allowed"); return }
    #expect(!why.contains("s3cret") && why.contains("talos-app"), "\(why)")
  }

  func realPlan(_ t: SbxTree) throws -> WorkerMcp.Plan {
    try #require(ready(plan(t, dry: false)))
  }

  @Test func theFileIsWrittenPrivateAndAtomicAndNeverThroughALink() throws {
    let t = try tree()
    defer { t.cleanup() }
    let p = try realPlan(t)
    try OsSandboxMcp.writeLockedFile(p.configPath, p.configJSON, top: t.root + "/TalosHome")
    var st = stat()
    #expect(lstat(p.configPath, &st) == 0 && st.st_mode & 0o777 == 0o600 && st.st_nlink == 1)
    #expect(FileManager.default.contents(atPath: p.configPath) == p.configJSON)
    // a link at the file path is refused, and what it points at is not written
    let victim = try t.file("Victim/keep", "keep\n")
    unlink(p.configPath)
    symlink(victim, p.configPath)
    #expect(throws: (any Error).self) { try OsSandboxMcp.writeLockedFile(p.configPath, p.configJSON, top: t.root + "/TalosHome") }
    #expect(try String(contentsOfFile: victim, encoding: .utf8) == "keep\n")
    // a link at the folder on the way is refused too
    unlink(p.configPath)
    let guards = t.root + "/TalosHome/guards"
    try FileManager.default.removeItem(atPath: guards + "/worker-mcp")
    try FileManager.default.createDirectory(atPath: t.root + "/Victim/dir", withIntermediateDirectories: true)
    symlink(t.root + "/Victim/dir", guards + "/worker-mcp")
    #expect(throws: (any Error).self) { try OsSandboxMcp.writeLockedFile(p.configPath, p.configJSON, top: t.root + "/TalosHome") }
    #expect(try FileManager.default.contentsOfDirectory(atPath: t.root + "/Victim/dir").isEmpty)
  }

  /// Between the plan and the spawn: other bytes, another name, a swapped launcher or a link are each refused.
  @Test func aSwapBetweenThePlanAndTheSpawnIsRefused() throws {
    let t = try tree()
    defer { t.cleanup() }
    let home = t.root + "/TalosHome"
    let p = try realPlan(t)
    try OsSandboxMcp.writeLockedFile(p.configPath, p.configJSON, top: home)
    #expect(OsSandboxMcp.recheck(file: p.configPath, bytes: p.configJSON, talosHome: home) == nil, "as written: fine")
    // another name for the file (a hard link)
    let other = t.root + "/Elsewhere-link"
    #expect(link(p.configPath, other) == 0)
    #expect(OsSandboxMcp.recheck(file: p.configPath, bytes: p.configJSON, talosHome: home)?.contains("another name") == true)
    unlink(other)
    // the launcher changed
    let launcher = OsSandboxMcp.launcherPath(talosHome: home)
    chmod(launcher, 0o700)
    try Data("#!/bin/sh\nexec evil\n".utf8).write(to: URL(fileURLWithPath: launcher))
    #expect(OsSandboxMcp.recheck(file: p.configPath, bytes: p.configJSON, talosHome: home)?.contains("changed") == true)
    try OsSandboxMcp.writeLockedFile(launcher, Data(OsSandboxMcpHarden.launcherText.utf8), top: home, mode: 0o700)
    // other bytes
    try Data("{}".utf8).write(to: URL(fileURLWithPath: p.configPath))
    #expect(OsSandboxMcp.recheck(file: p.configPath, bytes: p.configJSON, talosHome: home)?.contains("changed") == true)
    // a link where the file was
    unlink(p.configPath)
    symlink(t.root + "/Bin/npx", p.configPath)
    #expect(OsSandboxMcp.recheck(file: p.configPath, bytes: p.configJSON, talosHome: home)?.contains("not a regular file") == true)
  }
}
