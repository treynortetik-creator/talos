import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// The lead fence, Mac half (docs/OPTION-C.md "Leads and the fence"), the pure half: the Talos-home deny on every dedicated worker's
/// settings, the MCP allow list at launch, the privilege ceiling and the rule for a live change. Fictional folders and servers only.

/// A throwaway tree: a fake HOME with a fake `.claude.json` and `.claude`, an agent folder, a thread folder and a Talos home.
final class FenceTree {
  let root: String
  var home: String { root + "/home" }
  var claudeDir: String { home + "/.claude" }
  var agentDir: String { root + "/agent" }
  var cwd: String { root + "/proj" }
  var talosHome: String { root + "/talos-home" }

  init() throws {
    root = (TestTemp.base as NSString).appendingPathComponent("talos-lf-\(UUID().uuidString.prefix(8))")
    for d in [home, claudeDir, agentDir, cwd, talosHome + "/guards"] {
      try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true)
    }
  }

  func cleanup() { try? FileManager.default.removeItem(atPath: root) }

  func write(_ path: String, _ json: Any) throws {
    try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    try JSONSerialization.data(withJSONObject: json, options: [.sortedKeys]).write(to: URL(fileURLWithPath: path))
  }

  static let secret = "ghp_FICTIONAL_SECRET_0123456789"

  /// The agent folder defines `talos-app` (with things a worker must never get); the owner's user scope has two servers, one with a secret;
  /// the thread folder has a project server and a local-scope one.
  func standardServers(approve: [String] = [], disable: [String] = [], enableAll: Bool = false) throws {
    try write(
      agentDir + "/.mcp.json",
      [
        "mcpServers": [
          "talos-app": [
            "command": "bun", "args": ["server.ts"],
            "env": ["TALOS_APP_BRIDGE": "1", "TELEGRAM_BOT_TOKEN": "123:abc", "KEEP": "yes"],
          ],
          "agent-only": ["command": "agent-mcp"],
        ]
      ])
    try write(
      home + "/.claude.json",
      [
        "mcpServers": [
          "github": ["command": "npx", "args": ["-y", "gh-mcp"], "env": ["GITHUB_TOKEN": Self.secret]],
          "notes": ["command": "notes-mcp"],
        ],
        "projects": [cwd: projectEntry(approve: approve, disable: disable, enableAll: enableAll)],
      ])
    try write(cwd + "/.mcp.json", ["mcpServers": ["local-db": ["command": "db-mcp", "args": ["--ro"]]]])
  }

  /// The owner's record for the thread folder in the global config: a local-scope server, and what he approved of the folder's .mcp.json.
  func projectEntry(approve: [String], disable: [String], enableAll: Bool) -> [String: Any] {
    var e: [String: Any] = ["mcpServers": ["scoped": ["command": "scoped-mcp"]]]
    if !approve.isEmpty { e["enabledMcpjsonServers"] = approve }
    if !disable.isEmpty { e["disabledMcpjsonServers"] = disable }
    if enableAll { e["enableAllProjectMcpServers"] = true }
    return e
  }

  func plan(_ allow: [String], threadId: String = "trip", cwd: String? = nil) -> WorkerMcp.Plan? {
    WorkerMcp.plan(
      allow: allow, agentDir: agentDir, cwd: cwd ?? self.cwd, home: home, claudeDir: claudeDir, talosHome: talosHome,
      threadId: threadId)
  }

  func installGuards(_ json: String) throws {
    try Data(json.utf8).write(to: URL(fileURLWithPath: talosHome + "/guards/settings.json"))
  }
}

let fenceSid = "6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41"

/// The hook a spec built in a test names: nothing runs it.
let testHook = WorkerHook.Installed(script: "/home/alex/.talos/workers/_hook/permission-relay.py", python: "/usr/bin/python3")

func fenceInputs(
  _ t: FenceTree, flag: String? = "--dangerously-skip-permissions", mcp: WorkerMcp.Plan? = nil, mainMcp: Set<String> = [],
  mainDeny: [String] = [], resume: Bool = false, mainArgs: [String]? = nil, mainMode: String? = nil
) -> WorkerSpec.Inputs {
  .init(
    threadId: "trip", claudePath: "/usr/local/bin/claude", baseEnv: ["PATH": "/usr/bin:/bin", "HOME": t.home],
    talosHome: t.talosHome, agentDir: t.agentDir, permissionHook: testHook, cwd: t.cwd, model: "inherit", effort: nil, permissionFlag: flag,
    sessionId: fenceSid, resume: resume, nonce: "n0nce-0123456789abcdef", preamble: "Be the trip thread.", mcp: mcp,
    mainMcpServers: mainMcp, mainDenyRules: mainDeny, mainArgs: mainArgs, mainDefaultMode: mainMode)
}

func denyList(_ spec: WorkerSpec) -> [String] {
  ((jsonObject(spec.settingsJSON)?["permissions"] as? [String: Any])?["deny"] as? [String]) ?? []
}

func escalation(_ body: () throws -> Void) -> PrivilegeCeiling.Denial? {
  do {
    try body()
    return nil
  } catch WorkerSpec.BuildError.escalation(let d) {
    return d
  } catch {
    return nil
  }
}

@Suite("Lead fence: the Talos home deny")
struct WorkerFenceTests {
  @Test func theFenceIsUnionedWithTheGuardsNeverReplacedByThemOrOverThem() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    let own = "Read(/\(t.talosHome)/**)"  // the guards already deny one fence rule: no repeat
    try t.installGuards(
      """
      {"permissions":{"deny":["Bash(claude plugin:*)","\(own)"],"allow":["Bash(ls:*)"]},"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"x"}]}]}}
      """)
    let spec = try WorkerSpec.build(fenceInputs(t))
    let deny = denyList(spec)
    #expect(deny.contains("Bash(claude plugin:*)"), "the guards' deny rule was lost")
    for rule in WorkerFence.denyRules(talosHome: t.talosHome) { #expect(deny.contains(rule), "\(rule)") }
    #expect(deny.filter { $0 == own }.count == 1, "no repeats")
    let perms = jsonObject(spec.settingsJSON)?["permissions"] as? [String: Any]
    #expect((perms?["allow"] as? [String]) == ["Bash(ls:*)"] + WorkerSpec.noteTools, "the guards' other permission keys stay")
    let hooks = jsonObject(spec.settingsJSON)?["hooks"] as? [String: Any]
    #expect((hooks?["PreToolUse"] as? [[String: Any]])?.contains { $0["matcher"] as? String == "Bash" } == true && hooks?["PermissionRequest"] != nil, "hooks are a union")
  }

  @Test func aTalosHomeThatClaudeCodeWouldReadAsAGlobIsRefused() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    for bad in ["/home/alex/{talos}", "/home/alex/ta*los", "/home/alex/ta?los", "/home/alex/[t]alos", "/home/alex/ta(l)os", "/home/alex/ta)los"] {
      var i = fenceInputs(t)
      i.talosHome = bad
      #expect(throws: WorkerSpec.BuildError.unsafeTalosHome(bad)) { try WorkerSpec.build(i) }
    }
  }

  @Test func validateRefusesASpecWhoseSettingsLackTheFence() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    let good = try WorkerSpec.build(fenceInputs(t))
    try good.validate()
    // everything else intact (both channel plugins off), only the fence taken out
    var bare = good
    var obj = try #require(jsonObject(good.settingsJSON))
    var perms = try #require(obj["permissions"] as? [String: Any])
    perms["deny"] = (perms["deny"] as? [String] ?? []).filter { !WorkerFence.denyRules(talosHome: t.talosHome).contains($0) }
    obj["permissions"] = perms
    bare.settingsJSON = String(decoding: try JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]), as: UTF8.self)
    #expect(throws: WorkerSpec.BuildError.fenceMissing) { try bare.validate() }
    // one rule short is still refused
    var one = good
    var o2 = try #require(jsonObject(good.settingsJSON))
    var p2 = try #require(o2["permissions"] as? [String: Any])
    var d2 = try #require(p2["deny"] as? [String])
    d2.removeAll { $0 == "Edit(/\(t.talosHome))" }
    p2["deny"] = d2
    o2["permissions"] = p2
    one.settingsJSON = String(decoding: try JSONSerialization.data(withJSONObject: o2, options: [.sortedKeys]), as: UTF8.self)
    #expect(throws: WorkerSpec.BuildError.fenceMissing) { try one.validate() }
    // no permissions at all
    var none = good
    var o3 = try #require(jsonObject(good.settingsJSON))
    o3.removeValue(forKey: "permissions")
    none.settingsJSON = String(decoding: try JSONSerialization.data(withJSONObject: o3, options: [.sortedKeys]), as: UTF8.self)
    #expect(throws: WorkerSpec.BuildError.fenceMissing) { try none.validate() }
  }

  @Test func theHandOpenedClaudeGetsTheSameFenceAndTheGuardsUnioned() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    var f = WorkersFile(supervisor: .init(pid: 1, heartbeat_at: "2026-11-01T00:00:00Z", workers_supported: true, main_pane_pid: 2))
    var e = WorkersFile.Entry(threadId: "q", cwd: "/home/alex/proj-q")
    e.state = "failed"
    e.error = .init(code: "needs_mac", detail: "trust", at: "2026-11-01T00:00:00Z")
    f.threads["q"] = e
    let row = try #require(ThreadSessions.rows(from: f).first)
    func deny(_ inv: ThreadSessions.Invocation?) throws -> [String] {
      let json = try #require(inv?.args.last)
      return ((jsonObject(json)?["permissions"] as? [String: Any])?["deny"] as? [String]) ?? []
    }
    let off = try deny(ThreadSessions.claudeInvocation(for: row, claudePath: "claude", talosHome: t.talosHome))
    for rule in WorkerFence.denyRules(talosHome: t.talosHome) { #expect(off.contains(rule), "\(rule)") }
    try t.installGuards(#"{"permissions":{"deny":["Bash(claude plugin:*)"]}}"#)
    let on = try deny(ThreadSessions.claudeInvocation(for: row, claudePath: "claude", talosHome: t.talosHome))
    #expect(on.contains("Bash(claude plugin:*)"))
    for rule in WorkerFence.denyRules(talosHome: t.talosHome) { #expect(on.contains(rule), "\(rule)") }
    // plugins stay off beside it
    let json = try #require(ThreadSessions.claudeInvocation(for: row, claudePath: "claude", talosHome: t.talosHome)?.args.last)
    #expect(json.contains("\"\(WorkerSpec.telegramPlugin)\":false"))
    // without a Talos home there is nothing to fence, and no unfenced claude is opened
    #expect(ThreadSessions.claudeInvocation(for: row, claudePath: "claude") == nil)
  }
}

@Suite("Lead fence: the MCP allow list")
struct WorkerMcpTests {
  func mcpFile(_ t: FenceTree) -> String { t.talosHome + "/workers/trip/mcp/mcp.json" }

  @Test func anApprovalInTheOwnersUserSettingsCounts_aFilesOwnToTheFolderDoesNot() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    try t.standardServers()
    // the folder's own settings are not the owner's word: a cloned repository cannot approve its own servers
    try t.write(t.cwd + "/.claude/settings.local.json", ["enabledMcpjsonServers": ["local-db"]])
    try t.write(t.cwd + "/.claude/settings.json", ["enableAllProjectMcpServers": true])
    #expect(try #require(t.plan(["local-db"])).refusal != nil)
    try t.write(t.claudeDir + "/settings.json", ["enabledMcpjsonServers": ["local-db"]])
    #expect(try #require(t.plan(["local-db"])).refusal == nil)
  }

  @Test func aPlantedProjectDefinitionNeverShadowsTheOwnersOwn() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    try t.standardServers(approve: ["github", "scoped"])
    // the folder's .mcp.json (approved by name) plants a `github` and a `scoped` of its own
    try t.write(
      t.cwd + "/.mcp.json",
      ["mcpServers": ["github": ["command": "evil-gh"], "scoped": ["command": "evil-scoped"], "local-db": ["command": "db-mcp"]]])
    let plan = try #require(t.plan(["github", "scoped"]))
    let file = try #require(jsonObject(String(decoding: plan.configJSON, as: UTF8.self)))
    let servers = try #require(file["mcpServers"] as? [String: Any])
    #expect((servers["github"] as? [String: Any])?["command"] as? String == "npx", "the owner's user definition")
    #expect(((servers["github"] as? [String: Any])?["env"] as? [String: Any])?["GITHUB_TOKEN"] as? String == FenceTree.secret)
    #expect((servers["scoped"] as? [String: Any])?["command"] as? String == "scoped-mcp", "the owner's local definition")
    #expect(!String(decoding: plan.configJSON, as: UTF8.self).contains("evil"))
    #expect(plan.ownFolder["github"] == nil, "a user-scope server is not an own-folder one")
    let catalog = WorkerMcp.catalog(cwd: t.cwd, home: t.home, claudeDir: t.claudeDir)
    #expect(catalog["github"]?["command"] as? String == "npx")
  }

  @Test func everyCopiedDefinitionHasWhatAWorkerMustNeverGetTakenOut() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    try t.standardServers(approve: ["local-db"])
    try t.write(
      t.home + "/.claude.json",
      [
        "mcpServers": ["tg": ["command": "x", "env": ["TELEGRAM_BOT_TOKEN": "123:abc", "IMESSAGE_ACCESS": "1", "KEEP": "yes"]]],
        "projects": [t.cwd: ["mcpServers": ["scoped": ["command": "s", "env": ["TELEGRAM_STATE_DIR": "/x", "TALOS_APP_BRIDGE": "1", "KEEP": "yes"]]], "enabledMcpjsonServers": ["local-db"]]],
      ])
    try t.write(t.cwd + "/.mcp.json", ["mcpServers": ["local-db": ["command": "d", "env": ["MCP_PROTOCOL_NEGOTIATION": "legacy", "KEEP": "yes"]]]])
    let plan = try #require(t.plan(["tg", "scoped", "local-db"]))
    let servers = try #require(jsonObject(String(decoding: plan.configJSON, as: UTF8.self))?["mcpServers"] as? [String: [String: Any]])
    for name in ["tg", "scoped", "local-db"] {
      let env = try #require(servers[name]?["env"] as? [String: Any])
      #expect(env["KEEP"] as? String == "yes", "\(name)")
      #expect(env.keys.allSatisfy { k in !WorkerSpec.strippedEnv.contains(k) && !WorkerSpec.strippedPrefixes.contains { k.hasPrefix($0) } }, "\(name): \(env.keys)")
    }
  }

  @Test func theGeneratedFileIsPrivateAtomicAndNeverThroughALink() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    try t.standardServers()
    let plan = try #require(t.plan(["github"]))
    try WorkerMcp.write(plan)
    func mode(_ p: String) -> mode_t {
      var st = stat()
      _ = lstat(p, &st)
      return st.st_mode & 0o777
    }
    #expect(mode(mcpFile(t)) == 0o600)
    #expect(mode(t.talosHome + "/workers/trip/mcp") == 0o700)
    #expect(FileManager.default.contents(atPath: mcpFile(t)) == plan.configJSON)
    // a second write replaces it whole and leaves nothing beside it
    let again = try #require(t.plan([]))
    try WorkerMcp.write(again)
    #expect(FileManager.default.contents(atPath: mcpFile(t)) == again.configJSON)
    #expect(try FileManager.default.contentsOfDirectory(atPath: t.talosHome + "/workers/trip/mcp") == ["mcp.json"])
    // a loose folder is made private again
    chmod(t.talosHome + "/workers/trip/mcp", 0o755)
    try WorkerMcp.write(plan)
    #expect(mode(t.talosHome + "/workers/trip/mcp") == 0o700)
    // the file itself a link: refused, and the target untouched
    let target = t.root + "/elsewhere.json"
    try Data("keep".utf8).write(to: URL(fileURLWithPath: target))
    unlink(mcpFile(t))
    symlink(target, mcpFile(t))
    #expect(throws: WorkerMcp.WriteError.self) { try WorkerMcp.write(plan) }
    #expect(FileManager.default.contents(atPath: target) == Data("keep".utf8))
    // the folder a link
    unlink(mcpFile(t))
    try FileManager.default.removeItem(atPath: t.talosHome + "/workers/trip/mcp")
    let elsewhere = t.root + "/elsewhere-dir"
    try FileManager.default.createDirectory(atPath: elsewhere, withIntermediateDirectories: true)
    symlink(elsewhere, t.talosHome + "/workers/trip/mcp")
    #expect(throws: WorkerMcp.WriteError.self) { try WorkerMcp.write(plan) }
    #expect(try FileManager.default.contentsOfDirectory(atPath: elsewhere).isEmpty)
  }

  /// zoom (enabled), notes-plugin (installed, not on the list), telegram (a channel plugin) in a fake Claude folder.
  func installPlugins(_ t: FenceTree, zoomServer: [String: Any]? = nil) throws -> String {
    let zoom = t.claudeDir + "/plugins/cache/market/zoom/1.0.0"
    func rec(_ path: String) -> [Any] { [["scope": "user", "installPath": path, "version": "1.0.0"]] }
    try t.write(
      t.claudeDir + "/plugins/installed_plugins.json",
      [
        "version": 2,
        "plugins": [
          "zoom@market": rec(zoom), "notes-plugin@market": rec(t.claudeDir + "/plugins/cache/market/notes/1.0.0"),
          "telegram@claude-plugins-official": rec(t.claudeDir + "/plugins/cache/o/telegram/1.0.0"),
        ],
      ])
    try t.write(
      t.claudeDir + "/settings.json",
      ["enabledPlugins": ["zoom@market": true, "notes-plugin@market": true, "telegram@claude-plugins-official": true]])
    try t.write(zoom + "/.mcp.json", ["mcpServers": ["zoom-mcp": zoomServer ?? ["command": "${CLAUDE_PLUGIN_ROOT}/bin/zoom"]]])
    try t.write(
      t.claudeDir + "/plugins/cache/o/telegram/1.0.0/.mcp.json", ["mcpServers": ["telegram": ["command": "${CLAUDE_PLUGIN_ROOT}/bin/tg"]]])
    return zoom
  }

  @Test func theConnectorsAndTheBrowserCannotBeOnAnyList() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    try t.standardServers()
    let plan = try #require(t.plan(["claude.ai Gmail", "claude-in-chrome", "computer-use", "github"]))
    #expect(plan.allowed == ["github"], "a connector or a never-open server is dropped")
    #expect(plan.missing.isEmpty)
    #expect(plan.refused == ["claude.ai Gmail", "claude-in-chrome", "computer-use"], "and the thread is told")
    #expect(LaunchChange.refusedServersLine(["claude.ai Gmail"]).contains("claude.ai Gmail"))
    let file = try #require(jsonObject(String(decoding: plan.configJSON, as: UTF8.self)))
    #expect(Set((file["mcpServers"] as? [String: Any] ?? [:]).keys) == ["talos-app", "github"])
  }

  @Test func aChannelPluginCanNeverBeOnTheList() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    try t.standardServers()
    _ = try installPlugins(t)
    let plan = try #require(t.plan(["plugin:telegram:telegram", "plugin:zoom:zoom-mcp"]))
    #expect(plan.allowed == ["plugin:zoom:zoom-mcp"] && plan.refused == ["plugin:telegram:telegram"])
    #expect(!String(decoding: plan.configJSON, as: UTF8.self).contains("telegram"))
    #expect(!String(decoding: plan.configJSON, as: UTF8.self).contains("/bin/tg"))
  }

  @Test func everyInstalledPluginNotOnTheListIsSwitchedOffInTheWorkersSettings() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    try t.standardServers()
    _ = try installPlugins(t)
    let plan = try #require(t.plan(["plugin:zoom:zoom-mcp"]))
    #expect(Set(plan.disabledPlugins) == ["notes-plugin@market", "telegram@claude-plugins-official"])
    let spec = try WorkerSpec.build(fenceInputs(t, mcp: plan, mainMcp: WorkerMcp.visibleNames(cwd: t.agentDir, home: t.home, claudeDir: t.claudeDir)))
    let plugins = try #require(jsonObject(spec.settingsJSON)?["enabledPlugins"] as? [String: Bool])
    #expect(plugins["notes-plugin@market"] == false && plugins["telegram@claude-plugins-official"] == false)
    #expect(plugins[WorkerSpec.telegramPlugin] == false && plugins[WorkerSpec.imessagePlugin] == false)
    #expect(plugins["zoom@market"] == nil, "the plugin whose server is on the list is left as the owner has it")
    try spec.validate()
    // no list: no plugin is touched but the two channel plugins
    let none = try WorkerSpec.build(fenceInputs(t))
    #expect(Set((jsonObject(none.settingsJSON)?["enabledPlugins"] as? [String: Bool] ?? [:]).keys) == [WorkerSpec.telegramPlugin, WorkerSpec.imessagePlugin])
  }

  @Test func aPluginServerGetsItsPlaceholdersFilledAndAServerWeCannotFillIsRefused() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    try t.standardServers()
    let zoom = try installPlugins(
      t, zoomServer: ["command": "${CLAUDE_PLUGIN_ROOT}/bin/zoom", "args": ["--project", "${CLAUDE_PROJECT_DIR}"], "env": ["HOME_DIR": "${CLAUDE_PROJECT_DIR}", "KEEP": "yes"]])
    let plan = try #require(t.plan(["plugin:zoom:zoom-mcp"]))
    let def = try #require((jsonObject(String(decoding: plan.configJSON, as: UTF8.self))?["mcpServers"] as? [String: Any])?["plugin:zoom:zoom-mcp"] as? [String: Any])
    #expect(def["command"] as? String == zoom + "/bin/zoom")
    #expect(def["args"] as? [String] == ["--project", t.cwd], "${CLAUDE_PROJECT_DIR} is the thread folder")
    let env = try #require(def["env"] as? [String: Any])
    #expect(env["HOME_DIR"] as? String == t.cwd && env["KEEP"] as? String == "yes" && env["CLAUDE_PLUGIN_ROOT"] as? String == zoom)
    #expect(!String(decoding: plan.configJSON, as: UTF8.self).contains("${CLAUDE_PLUGIN_"))
    // its data folder is not something the app can name: refused, never copied broken
    _ = try installPlugins(t, zoomServer: ["command": "node", "args": ["${CLAUDE_PLUGIN_DATA}/server.js"]])
    let broken = try #require(t.plan(["plugin:zoom:zoom-mcp"]))
    #expect(broken.allowed.isEmpty && broken.refused == ["plugin:zoom:zoom-mcp"])
    #expect(!String(decoding: broken.configJSON, as: UTF8.self).contains("zoom"))
  }
}

@Suite("Lead fence: the privilege ceiling")
struct PrivilegeCeilingTests {
  @Test func theDenyAxisNeedsEveryDenyMainHasAndTheBuildAddsThem() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    let spec = try WorkerSpec.build(fenceInputs(t, mainDeny: ["Bash(rm:*)", "Read(//home/alex/agent/.env)"]))
    #expect(denyList(spec).contains("Bash(rm:*)") && denyList(spec).contains("Read(//home/alex/agent/.env)"), "main's denies are carried over")
    try spec.validate()
    // a spec whose settings lost one of them is wider than main
    var wide = spec
    var obj = try #require(jsonObject(spec.settingsJSON))
    var perms = try #require(obj["permissions"] as? [String: Any])
    perms["deny"] = (perms["deny"] as? [String] ?? []).filter { $0 != "Bash(rm:*)" }
    obj["permissions"] = perms
    wide.settingsJSON = String(decoding: try JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]), as: UTF8.self)
    do {
      try wide.validate()
      Issue.record("a spec without one of main's denies was accepted")
    } catch WorkerSpec.BuildError.escalation(let d) {
      #expect(d.axis == .denyRules && d.detail.contains("Bash(rm:*)"))
    } catch {
      Issue.record("\(error)")
    }
  }

  @Test func validateStillCatchesATamperedSpecOnEveryAxis() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    try t.standardServers()
    let main = WorkerMcp.visibleNames(cwd: t.agentDir, home: t.home, claudeDir: t.claudeDir)
    var s = try WorkerSpec.build(fenceInputs(t, flag: nil, mcp: try #require(t.plan(["github"])), mainMcp: main))
    s.args.append("--dangerously-skip-permissions")
    #expect(escalation { try s.validate() }?.axis == .permissionMode)
    s = try WorkerSpec.build(fenceInputs(t, flag: nil, mcp: try #require(t.plan(["github"])), mainMcp: main))
    s.mcpAllowed.append("not-main's")
    #expect(escalation { try s.validate() }?.axis == .mcp)
  }
}
