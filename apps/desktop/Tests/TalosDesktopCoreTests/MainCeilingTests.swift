import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// The privilege ceiling's reading of what Main runs under (the Linux supervisor's cases, apps/bridge/test/supervisor): whole-tool
/// deny rules, rules that match at any depth, a mode name nobody knows, and Main's own `--settings`. Fictional folders only.
@Suite("Main's ceiling: deny rules made absolute")
struct MainCeilingRuleTests {
  @Test func aMainMadeReadOnlyLeavesItsWorkerReadOnlyEverywhere() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    try t.write(t.agentDir + "/.claude/settings.json", ["permissions": ["deny": ["Edit(*)", "Write()"]]])
    try t.installGuards(#"{"permissions":{"deny":["NotebookEdit(*)","MultiEdit()"]}}"#)
    let rules = PrivilegeCeiling.mainDenyRules(agentDir: t.agentDir, talosHome: t.talosHome)
    #expect(Set(rules) == ["Edit(*)", "Write()", "NotebookEdit(*)", "MultiEdit()"], "\(rules)")
    // and in the settings the worker is launched with: main's, and the guards' own copy that `anchoring` writes
    let deny = denyList(try WorkerSpec.build(fenceInputs(t, mainDeny: rules)))
    for whole in ["Edit(*)", "Write()", "NotebookEdit(*)", "MultiEdit()"] { #expect(deny.contains(whole), "\(whole): \(deny)") }
    // (the settings-file deny names the agent folder's .claude, .mcp.json and .env*: that is its own rule, not main's made narrower)
    #expect(!deny.contains { !isFenceRule($0) && ($0.hasPrefix("Edit(/\(t.agentDir)") || $0.hasPrefix("Write(/\(t.agentDir)")) }, "\(deny)")
    let anchored = WorkerFence.anchoring(["permissions": ["deny": ["Edit(*)", "Write()"]]], slashAnchor: "/g", cwdAnchor: t.agentDir)
    #expect((anchored["permissions"] as? [String: Any])?["deny"] as? [String] == ["Edit(*)", "Write()"])
  }
}

@Suite("Main's ceiling: a mode name nobody knows")
struct MainCeilingModeTests {
  /// Issue 2119. The bridge's twin: worker-spec.test.ts, "refuses plan against dontAsk in both directions".
  @Test func planAndDontAskAreRefusedAgainstEachOtherInBothDirections() {
    func check(_ args: [String], _ mode: String, _ main: PrivilegeCeiling.Main) -> PrivilegeCeiling.Denial? {
      PrivilegeCeiling.check(args: args, settings: ["permissions": ["defaultMode": mode]], mcpAllowed: [], mcpOwnFolder: [], main: main)
    }
    let reach = ["--allow-dangerously-skip-permissions"]
    for (worker, main) in [("dontAsk", "plan"), ("plan", "dontAsk")] {
      let d = check([], worker, .init(defaultMode: main))
      #expect(d?.axis == .permissionMode, "\(worker) under \(main)")
      #expect(d?.detail.contains("in \(worker) mode and the main session in \(main) mode") == true)
      #expect(d?.detail.contains("must run in the same mode") == true && d?.detail.contains("wider") == false)
      #expect(check(["--permission-mode=\(worker)"], main, .init(defaultMode: main))?.axis == .permissionMode)
      #expect(check([], worker, .init(permissionArgs: ["--permission-mode", main]))?.axis == .permissionMode)
      // a bypass that is only reachable makes both ranks the widest: the modes they start in still differ
      #expect(check(reach, worker, .init(permissionArgs: reach, defaultMode: main))?.axis == .permissionMode)
      #expect(check([], main, .init(defaultMode: main)) == nil, "the same mode is let through")
      #expect(check([], worker, .init(defaultMode: "default")) == nil, "and both are narrower than default")
    }
    // a main whose mode nobody knows counts as plan, so a dontAsk worker under it is refused too
    #expect(check([], "dontAsk", .init(defaultMode: "yolo"))?.axis == .permissionMode)
  }

  @Test func aWorkerUnderAMainWithAnUnknownModeStartsInPlan() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    let spec = try WorkerSpec.build(fenceInputs(t, flag: nil, mainMode: "yolo"))
    #expect(((jsonObject(spec.settingsJSON)?["permissions"] as? [String: Any])?["defaultMode"] as? String) == "plan")
    // a folder that asks for more is not let through by it
    try t.write(t.cwd + "/.claude/settings.json", ["permissions": ["defaultMode": "acceptEdits"]])
    let again = try WorkerSpec.build(fenceInputs(t, flag: nil, mainMode: "yolo"))
    #expect(((jsonObject(again.settingsJSON)?["permissions"] as? [String: Any])?["defaultMode"] as? String) == "plan")
    // the owner's bypass flag on a worker under such a main is wider than main
    #expect(escalation { _ = try WorkerSpec.build(fenceInputs(t, mainArgs: ["--permission-mode", "somethingnew"])) }?.axis == .permissionMode)
  }
}

@Suite("Main's ceiling: main's own --settings")
struct MainOwnSettingsTests {
  /// A fence tree with a folder for settings files that is neither the agent folder nor the Talos home.
  func tree() throws -> (t: FenceTree, cfg: String) {
    let t = try FenceTree()
    let cfg = t.root + "/cfg"
    try FileManager.default.createDirectory(atPath: cfg, withIntermediateDirectories: true)
    return (t, cfg)
  }
  func text(_ path: String, _ s: String) throws {
    try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    try Data(s.utf8).write(to: URL(fileURLWithPath: path))
  }
  func read(_ t: FenceTree, _ args: [String], env: [String: String] = [:]) -> MainOwnSettings {
    MainOwnSettings.read(args: args, agentDir: t.agentDir, env: env, uid: 501)
  }

  @Test func itsDenyRulesAreInTheCeilingMadeAbsoluteWhereTheyWereDefined() throws {
    let (t, cfg) = try tree()
    defer { t.cleanup() }
    try t.write(t.agentDir + "/.claude/settings.json", ["permissions": ["deny": ["Bash(rm:*)"]]])
    try t.installGuards(#"{"permissions":{"deny":["Bash(claude plugin:*)"]}}"#)
    try text(cfg + "/own.json", #"{"permissions":{"deny":["Read(./secrets/**)","Read(/notes/**)","Bash(curl:*)",7,"Edit(*)","Read(.env)"]}}"#)
    let agent = try #require(MainOwnSettings.real(t.agentDir))
    let folder = try #require(MainOwnSettings.real(cfg))
    let c = MainOwnSettings.ceiling(read(t, ["--settings", cfg + "/own.json"]), args: ["--settings", cfg + "/own.json"], agentDir: t.agentDir, talosHome: t.talosHome, claudeDir: t.claudeDir, managedDir: nil)
    #expect(c.denyRules.contains("Read(/\(agent)/secrets/**)"), "relative: main's folder, as the kernel has it: \(c.denyRules)")
    #expect(c.denyRules.contains("Read(/\(folder)/notes/**)"), "/-rooted: the file's own folder")
    #expect(c.denyRules.contains("Bash(curl:*)") && c.denyRules.contains("Edit(*)") && c.denyRules.contains("Read(/\(agent)/**/.env)"))
    #expect(c.denyRules.contains("Bash(rm:*)") && c.denyRules.contains("Bash(claude plugin:*)"), "the project's and the guards' stay")
    // and they reach the worker's settings
    let spec = try WorkerSpec.build(fenceInputs(t, mainDeny: c.denyRules))
    for r in ["Read(/\(folder)/notes/**)", "Bash(curl:*)", "Edit(*)"] { #expect(denyList(spec).contains(r), "\(r)") }
  }

  @Test func aFileReachedThroughALinkRootsItsSlashRulesWhereItReallyIs() throws {
    let (t, cfg) = try tree()
    defer { t.cleanup() }
    try t.write(cfg + "/main.json", ["permissions": ["deny": ["Read(/secrets/**)"]]])
    try FileManager.default.createSymbolicLink(atPath: t.agentDir + "/main.json", withDestinationPath: cfg + "/main.json")
    guard case .readable(_, let deny, _) = read(t, ["--settings", "main.json"]) else {
      Issue.record("not read through the link")
      return
    }
    // where it really is, and where the arguments say it is: whichever Claude Code roots at, the worker has the rule
    #expect(deny.contains("Read(/\(try #require(MainOwnSettings.real(cfg)))/secrets/**)"), "\(deny)")
    #expect(deny.contains("Read(/\(t.agentDir)/secrets/**)"), "\(deny)")
  }

  @Test func aSlashRuleUnderAFolderNoRuleCanNameIsUnreadableAndAnUnreadableReadIsNeverWiderThanPlan() throws {
    let (t, cfg) = try tree()
    defer { t.cleanup() }
    let odd = cfg + "/own [v2]"
    try FileManager.default.createDirectory(atPath: odd, withIntermediateDirectories: true)
    try t.write(odd + "/a.json", ["permissions": ["deny": ["Read(/secrets/**)"]]])
    #expect(read(t, ["--settings", odd + "/a.json"]) == .unreadable(what: odd + "/a.json"), "[v2] would be read as a glob: the rule would match nothing")
    // rules that are not rooted at the file's folder are as they were
    try t.write(odd + "/b.json", ["permissions": ["deny": ["Bash(/bin/rm:*)", "Read(//etc/x)", "Edit(*)"]]])
    #expect(read(t, ["--settings", odd + "/b.json"]) == .readable(mode: nil, deny: ["Bash(/bin/rm:*)", "Read(//etc/x)", "Edit(*)"]))
    // never asked for (the start is refused first), and never wider if it is
    try t.write(t.claudeDir + "/settings.json", ["permissions": ["defaultMode": "bypassPermissions"]])
    let c = MainOwnSettings.ceiling(.unreadable(what: "x"), args: [], agentDir: t.agentDir, talosHome: t.talosHome, claudeDir: t.claudeDir, managedDir: nil)
    #expect(c.defaultMode == "plan")
  }
}

/// One of the rules that keep a session from editing a folder's Claude Code files (`WorkerFence.projectFiles`).
func isFenceRule(_ rule: String) -> Bool {
  WorkerFence.projectFiles.contains { rule.hasSuffix($0 + ")") } || rule.contains("/hooks)") || rule.contains("/hooks/**)")
}
