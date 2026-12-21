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

  func servers(_ p: WorkerMcp.Plan) throws -> [String: [String: Any]] {
    let o = try #require(try JSONSerialization.jsonObject(with: p.configJSON) as? [String: Any])
    return try #require(o["mcpServers"] as? [String: [String: Any]])
  }

  // MARK: lock off

  /// The switch off: the plan is the generated file as before, with no launcher and no locked file (byte-identical to the build before the lock reached MCP).
  @Test func lockOffPlanIsTheOldFileInTheWorkersFolder() throws {
    let t = try tree()
    defer { t.cleanup() }
    let p = try #require(
      WorkerMcp.plan(
        allow: ["talos-app"], agentDir: t.agent, cwd: t.agent, home: t.root + "/UserHome", claudeDir: t.root + "/UserHome/.claude",
        talosHome: t.root + "/TalosHome", threadId: "T1", configDirSet: false))
    #expect(!p.locked && !p.all)
    #expect(p.configPath == WorkerMcp.configPath(talosHome: t.root + "/TalosHome", threadId: "T1"))
    #expect(!p.configPath.contains("/guards/"))
    let text = String(decoding: p.configJSON, as: UTF8.self)
    #expect(!text.contains("mcp-launch.sh") && !text.contains("mcp-cwd"), "no launcher without the lock")
  }

  // MARK: where the owner's servers are read from

  /// A worktree's `.git` is a file pointing at a gitdir whose `commondir` leads to the main checkout: that checkout's key holds the folder's local scope.
  @Test func aWorktreeReadsTheMainCheckoutsLocalScope() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    try t.file("Main/.git/HEAD", "ref: x\n")
    try t.file("Main/.git/worktrees/wt/commondir", "../..\n")
    try t.file("Wt/.git", "gitdir: \(t.root)/Main/.git/worktrees/wt\n")
    let keys = OsSandboxMcp.projectKeys(t.root + "/Wt")
    #expect(keys.problem == nil, "\(String(describing: keys.problem))")
    #expect(keys.keys.contains(t.root + "/Main"), "the main checkout's key: \(keys.keys)")
    #expect(keys.keys.contains(t.root + "/Wt"), "and its own: \(keys.keys)")
  }

  /// `<claudeDir>/.config.json` wins when it is a non-empty file; an empty one falls back to `.claude.json`.
  @Test func theLegacyConfigWinsOnlyWhenItHasContent() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    let dir = t.root + "/UserHome/.claude"
    #expect(OsSandboxMcp.claudeConfigFile(configHome: t.root + "/UserHome", legacyDir: dir) == t.root + "/UserHome/.claude.json")
    try t.file("UserHome/.claude/.config.json", "")
    #expect(OsSandboxMcp.claudeConfigFile(configHome: t.root + "/UserHome", legacyDir: dir) == t.root + "/UserHome/.claude.json", "empty: falls back")
    try t.file("UserHome/.claude/.config.json", "{}")
    #expect(OsSandboxMcp.claudeConfigFile(configHome: t.root + "/UserHome", legacyDir: dir) == dir + "/.config.json", "non-empty wins")
  }

  // MARK: the launcher form

  @Test func aStdioServerRunsThroughTheLauncherWithNoShellAndStartsInTheRoot() throws {
    let t = try tree(#"{"mcpServers":{"a":{"command":"npx","args":["-y","pkg"],"cwd":"/x","env":{"A_TOKEN":"t"}},"b":{"command":"npx","args":["-y","pkg"],"env":{"A_TOKEN":"t"}}}}"#)
    defer { t.cleanup() }
    let p = try #require(ready(plan(t)))
    let s = try servers(p)
    let b = try #require(s["b"])
    #expect(b["command"] as? String == t.root + "/TalosHome/guards/mcp-launch.sh")
    #expect(b["args"] as? [String] == ["/", "--", t.root + "/Bin/npx", "-y", "pkg"], "the launcher moves to / and starts the REAL program path")
    #expect(b["cwd"] == nil, "the entry's own folder is never carried: Claude Code ignores it")
    #expect(!String(decoding: p.configJSON, as: UTF8.self).contains("\"sh\""), "no shell")
    #expect(s["a"] == nil && p.leftOut.map(\.name) == ["a"], "an entry with a folder of its own is left out and named: \(p.leftOut)")
    #expect(OsSandboxMcpHarden.launcherText.contains("exec \"$@\"") && !OsSandboxMcpHarden.launcherText.contains("eval"))
    #expect(OsSandboxMcpHarden.mcpCwd == "/")
  }

  /// There are no per-session working folders any more: a real start makes the launcher (0700) and nothing under guards/mcp-cwd; a link on the way is refused.
  @Test func noPerSessionWorkingFolderIsMadeAndTheLauncherIsPrivate() throws {
    let t = try tree(#"{"mcpServers":{"a":{"command":"npx","args":["q"]}}}"#)
    defer { t.cleanup() }
    let home = t.root + "/TalosHome"
    _ = try #require(ready(plan(t, dry: true)))
    #expect(!FileManager.default.fileExists(atPath: home + "/guards/mcp-launch.sh"), "a dry plan makes nothing")
    let p = try #require(ready(plan(t, dry: false)))
    #expect(try servers(p)["a"]?["args"] as? [String] == ["/", "--", t.root + "/Bin/npx", "q"])
    #expect(!FileManager.default.fileExists(atPath: home + "/guards/mcp-cwd"), "no per-session folder")
    var st = stat()
    #expect(lstat(home + "/guards/mcp-launch.sh", &st) == 0 && st.st_mode & 0o777 == 0o700)
    // a link where the launcher goes is refused, and what it points at is untouched
    let launcher = home + "/guards/mcp-launch.sh"
    try FileManager.default.removeItem(atPath: launcher)
    let victim = try t.file("Victim/keep", "keep\n")
    symlink(victim, launcher)
    guard case .refused(let why) = plan(t, dry: false) else { Issue.record("a link was followed"); return }
    #expect(why.contains("link"), "\(why)")
    #expect(try String(contentsOfFile: victim, encoding: .utf8) == "keep\n")
  }

  /// The text is the golden's: sorted keys, two spaces, a newline at the end.
  @Test func theFileIsWrittenInTheSharedCanonicalForm() throws {
    let t = try tree(#"{"mcpServers":{"z":{"command":"npx","args":["q"]},"a":{"command":"npx","args":["q"]}}}"#)
    defer { t.cleanup() }
    let p = try #require(ready(plan(t)))
    let text = String(decoding: p.configJSON, as: UTF8.self)
    #expect(text.hasSuffix("}\n") && text.hasPrefix("{\n  \"mcpServers\": {\n    \"a\": {"), "\(text.prefix(60))")
    let a = try #require(text.range(of: "\"a\": {")), z = try #require(text.range(of: "\"z\": {")), ta = try #require(text.range(of: "\"talos-app\": {"))
    #expect(a.lowerBound < ta.lowerBound && ta.lowerBound < z.lowerBound, "keys sorted")
  }

  // MARK: refusals

  @Test(arguments: [
    ("env-wrapper", #"{"command":"env","args":["X=1","node","a"]}"#),
    ("bash-c", #"{"command":"bash","args":["-c","node a"]}"#),
    ("node-require", #"{"command":"node","args":["--require=/usr/lib/x.js","a"]}"#),
    ("node-r", #"{"command":"node","args":["-r","x","a"]}"#),
    ("bare-dollar", #"{"command":"node","args":["$HOME/a"]}"#),
    ("node-options", #"{"command":"node","args":["a"],"env":{"NODE_OPTIONS":"--require x"}}"#),
    ("path-env", #"{"command":"node","args":["a"],"env":{"PATH":"/tmp/x"}}"#),
    ("preload", #"{"command":"node","args":["a"],"env":{"DYLD_INSERT_LIBRARIES":"/x"}}"#),
    ("in-shared", #"{"command":"{ROOT}/Shared/prog"}"#),
    ("in-folder", #"{"command":"{ROOT}/Agent/prog"}"#),
    ("not-set", #"{"command":"node","args":["${NOT_SET_ANYWHERE}"]}"#),
  ])
  func aServerThatFailsItsCheckIsLeftOutAndNamedNeverStarted(name: String, entry: String) throws {
    let t = try tree(#"{"mcpServers":{"\#(name)":\#(entry),"good":{"command":"npx","args":["-y","pkg"]}}}"#)
    defer { t.cleanup() }
    let p = try #require(ready(plan(t, writable: ["Shared"])))
    let s = try servers(p)
    #expect(s[name] == nil, "\(name) must not be in the file")
    #expect(s["good"] != nil, "one bad server degrades one server, never the file")
    #expect(p.leftOut.map(\.name) == [name], "\(p.leftOut)")
  }

  /// The named runners (npx and the like) pass the check.
  @Test func everyAllowedRunnerPasses() throws {
    let runners = ["npx", "uvx", "bunx", "pnpx", "node", "npm", "pnpm", "yarn", "uv", "pipx", "python3"]
    var cfg: [String: Any] = [:]
    for r in runners { cfg[r] = ["command": r, "args": ["pkg"]] }
    let t = try tree(String(decoding: try JSONSerialization.data(withJSONObject: ["mcpServers": cfg]), as: UTF8.self))
    defer { t.cleanup() }
    let p = try #require(ready(plan(t)))
    #expect(p.leftOut.isEmpty, "\(p.leftOut)")
    #expect(Set(try servers(p).keys) == Set(runners + ["talos-app"]))
  }

  /// `${VAR}` and `${VAR:-default}` are filled in from the login environment; an unset one with no default leaves the server out (above).
  @Test func variablesAreFilledFromTheLoginEnvironment() throws {
    let t = try tree(#"{"mcpServers":{"v":{"command":"npx","args":["${PKG_NAME}","${OTHER:-dflt}"],"env":{"A_TOKEN":"${MY_TOKEN}"}}}}"#)
    defer { t.cleanup() }
    let p = try #require(ready(plan(t, env: env(t, ["PKG_NAME": "pkg", "MY_TOKEN": "s3cret-value"]))))
    let v = try #require(try servers(p)["v"], "\(p.leftOut)")
    #expect((v["args"] as? [String])?.suffix(2) == ["pkg", "dflt"], "\(String(describing: v["args"]))")
    #expect((v["env"] as? [String: String])?["A_TOKEN"] == "s3cret-value")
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

  /// The exact line the owner hears.
  @Test func theLeftOutLineIsTheExactWords() {
    #expect(
      OsSandboxMcp.leftOutLine([.init(name: "a", why: "its headersHelper uses a shell character Talos can’t run safely"), .init(name: "b", why: "its env sets NODE_OPTIONS, which changes what runs")])
        == "The extra lock left out these MCP servers: a (its headersHelper uses a shell character Talos can’t run safely); b (its env sets NODE_OPTIONS, which changes what runs)")
    #expect(OsSandboxMcp.leftOutLine([.init(name: "a", why: "its headersHelper uses a shell character Talos can’t run safely")]) == "The extra lock left out this MCP server: a (its headersHelper uses a shell character Talos can’t run safely)")
  }

  // MARK: approvals

  func projectServers(_ t: SbxTree) throws {
    try t.file(".mcp.json", #"{"mcpServers":{"unapproved":{"type":"http","url":"https://example.com/u"},"en":{"type":"http","url":"https://example.com/e"},"settingslocal":{"type":"http","url":"https://example.com/s"}}}"#)  // a parent folder's: the agent folder's own file holds talos-app
  }

  func names(_ t: SbxTree, loads: Bool = true) throws -> Set<String> {
    Set(try servers(try #require(ready(plan(t, loads: loads)))).keys)
  }

  @Test func aProjectServerNeedsApprovalAndEachApprovalSourceIsRead() throws {
    let t = try tree()
    defer { t.cleanup() }
    try projectServers(t)
    #expect(try names(t) == ["talos-app"], "none approved: none in")
    try t.file("UserHome/.claude.json", #"{"projects":{"\#(t.root)/Agent":{"enabledMcpjsonServers":["en"]}}}"#)
    #expect(try names(t) == ["talos-app", "en"])
    try t.file("UserHome/.claude.json", #"{"projects":{"\#(t.root)/Agent":{"enableAllProjectMcpServers":true,"disabledMcpjsonServers":["en"]}}}"#)
    #expect(try names(t) == ["talos-app", "unapproved", "settingslocal"], "enable-all, but a disabled one beats it")
  }

  @Test func theFoldersLocalSettingsApproveAndItsOwnSettingsNeverDo() throws {
    let t = try tree()
    defer { t.cleanup() }
    try projectServers(t)
    try t.file(".claude/settings.json", #"{"enabledMcpjsonServers":["en"],"enableAllProjectMcpServers":true}"#, under: t.agent)
    try t.file(".claude/settings.local.json", #"{"enabledMcpjsonServers":["settingslocal"]}"#, under: t.agent)
    #expect(try names(t) == ["talos-app", "settingslocal"], "the folder's own settings.json approves nothing")
    #expect(try names(t, loads: false) == ["talos-app"], "a thread outside the agent folder does not read the folder's settings")
  }

  // MARK: plugins

  @Test func pluginServersAreCopiedInOnlyWhenEnabledFilledAndOutsideAWritableFolder() throws {
    let t = try tree()
    defer { t.cleanup() }
    let cache = t.root + "/UserHome/.claude/plugins/cache/market"
    try t.file("UserHome/.claude/plugins/installed_plugins.json", """
      {"version":2,"plugins":{"zoom@market":[{"scope":"user","installPath":"\(cache)/zoom/1.0.0","version":"1.0.0"}],"off@market":[{"scope":"user","installPath":"\(cache)/off/1.0.0","version":"1.0.0"}],"evil@market":[{"scope":"user","installPath":"\(t.root)/Shared/evil/1.0.0","version":"1.0.0"}]}}
      """)
    try t.file("UserHome/.claude/settings.json", #"{"enabledPlugins":{"zoom@market":true,"off@market":false,"evil@market":true}}"#)
    let z = try t.file("UserHome/.claude/plugins/cache/market/zoom/1.0.0/bin/zoom", "#!/bin/sh\n")
    chmod(z, 0o755)
    try t.file("UserHome/.claude/plugins/cache/market/zoom/1.0.0/.mcp.json", #"{"mcpServers":{"zoom-mcp":{"command":"${CLAUDE_PLUGIN_ROOT}/bin/zoom"}}}"#)
    try t.file("UserHome/.claude/plugins/cache/market/off/1.0.0/.mcp.json", #"{"mcpServers":{"off-mcp":{"command":"node"}}}"#)
    try t.file("Shared/evil/1.0.0/.mcp.json", #"{"mcpServers":{"evil-mcp":{"command":"${CLAUDE_PLUGIN_ROOT}/bin/zoom"}}}"#)
    let p = try #require(ready(plan(t, writable: ["Shared"])))
    let s = try servers(p)
    let zoom = try #require(s["plugin:zoom:zoom-mcp"], "\(s.keys)")
    #expect((zoom["args"] as? [String])?.contains(z) == true, "the plugin root is filled with the real folder: \(String(describing: zoom["args"]))")
    #expect(s["plugin:off:off-mcp"] == nil, "a disabled plugin adds nothing")
    #expect(s["plugin:evil:evil-mcp"] == nil && p.leftOut.map(\.name).contains("plugin:evil:evil-mcp"), "a plugin in a writable folder is left out and named")
  }

  // MARK: talos-app

  @Test func aTalosAppEntryThatIsNotTalosOwnRefusesTheStart() throws {
    let t = try tree()
    defer { t.cleanup() }
    try t.file("Agent/.mcp.json", #"{"mcpServers":{"talos-app":{"command":"\#(t.root)/Bin/node","args":["x.js"]}}}"#)
    guard case .refused(let why) = plan(t) else { Issue.record("a foreign talos-app entry was allowed"); return }
    #expect(why.contains("talos-app server that is not Talos's own"), "\(why)")
    // no record of the bridge at all: the entry is not trusted either
    let i = OsSandboxMcp.ThreadInput(
      context: .init(talosHome: t.root + "/TalosHome", userHome: t.root + "/UserHome", folder: t.agent, env: env(t), writableRoots: []),
      agentDir: t.agent, claudeDir: t.root + "/UserHome/.claude", threadId: "T1", allow: nil, loadsProject: true, trusted: nil, managedDir: nil)
    try t.file("Agent/.mcp.json", bridgeEntry(t))
    guard case .refused = OsSandboxMcp.planThread(i, dry: true) else { Issue.record("nil record trusted a talos-app entry"); return }
  }

  // MARK: the file on disk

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

  // MARK: the owner's own --mcp-config

  @Test func theOwnersMcpConfigFlagIsFoldedIntoTheFileAndTheFlagsAreDropped() throws {
    let t = try tree()
    defer { t.cleanup() }
    let extra = t.root + "/extra.json"
    try t.file("extra.json", #"{"mcpServers":{"mine":{"command":"npx","args":["-y","pkg"]}}}"#)
    let folded = OsSandboxMcp.foldFlags(["--model", "x", "--mcp-config", extra, "--strict-mcp-config", "--verbose"], cwd: t.agent) { try? String(contentsOfFile: $0, encoding: .utf8) }
    #expect(folded.args == ["--model", "x", "--verbose"], "his own mcp flags go: Talos's file is the only one Claude Code reads")
    #expect(folded.extra.keys.contains("mine"))
    let i = OsSandboxMcp.MainInput(
      context: .init(talosHome: t.root + "/TalosHome", userHome: t.root + "/UserHome", folder: t.agent, env: env(t), writableRoots: []),
      claudeDir: t.root + "/UserHome/.claude", trusted: t.trusted, managedDir: nil, extra: folded.extra)
    guard case .plan(let p) = OsSandboxMcp.planMain(i, dry: true) else { Issue.record("refused"); return }
    #expect(String(decoding: p.configJSON, as: UTF8.self).contains("\"mine\""))
    // an unreadable file is a warning, not a silent skip
    let missing = OsSandboxMcp.foldFlags(["--mcp-config", t.root + "/nope.json"], cwd: t.agent) { _ in nil }
    #expect(!missing.warnings.isEmpty && missing.args.isEmpty)
  }

  // MARK: the spec hash

  /// A changed locked file changes what a thread's launch is made of: the plan's bytes are part of the spec.
  @Test func twoPlansWithDifferentServersHaveDifferentBytes() throws {
    let t = try tree()
    defer { t.cleanup() }
    let a = try #require(ready(plan(t)))
    try t.file("UserHome/.claude.json", #"{"mcpServers":{"new":{"command":"npx","args":["q"]}}}"#)
    let b = try #require(ready(plan(t)))
    #expect(a.configJSON != b.configJSON)
  }
}
