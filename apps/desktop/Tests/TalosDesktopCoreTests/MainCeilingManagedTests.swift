import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// The ceiling under Claude Code's managed settings, main's `--setting-sources` and its arguments as Claude Code reads them: the
/// Linux supervisor's cases (apps/bridge/test/supervisor/workers-wiring.test.ts). The managed folder is always one of the test's own.
@Suite("Main's ceiling: managed settings, --setting-sources and main's arguments")
struct MainCeilingManagedTests {
  final class Home {
    let t: FenceTree
    var managed: String { t.root + "/managed" }
    init() throws {
      t = try FenceTree()
      try FileManager.default.createDirectory(atPath: managed + "/managed-settings.d", withIntermediateDirectories: true)
      try FileManager.default.createDirectory(atPath: t.agentDir + "/.claude", withIntermediateDirectories: true)
    }
    func put(_ path: String, _ permissions: Any) throws { try t.write(path, ["permissions": permissions]) }
    func text(_ path: String, _ s: String) throws { try Data(s.utf8).write(to: URL(fileURLWithPath: path)) }
    func ceiling(_ args: [String] = []) -> MainOwnSettings.Ceiling {
      let own = MainOwnSettings.read(args: args, agentDir: t.agentDir, env: [:], uid: 501)
      return MainOwnSettings.ceiling(own, args: args, agentDir: t.agentDir, talosHome: t.talosHome, claudeDir: t.claudeDir, managedDir: managed)
    }
    var user: String { t.claudeDir + "/settings.json" }
    var managedFile: String { managed + "/managed-settings.json" }
    func dropIn(_ n: String) -> String { managed + "/managed-settings.d/" + n }
  }

  @Test func aManagedModeOutranksTheUsersAndSeveralDocumentsGiveTheNarrowest() throws {
    let h = try Home()
    defer { h.t.cleanup() }
    try h.put(h.user, ["defaultMode": "acceptEdits"])
    try h.put(h.managedFile, ["defaultMode": "plan"])
    #expect(h.ceiling().defaultMode == "plan")
    try h.put(h.managedFile, ["defaultMode": "acceptEdits"])
    try h.put(h.dropIn("10-org.json"), ["defaultMode": "default"])
    #expect(h.ceiling().defaultMode == "default")
    // no managed folder given: none is read
    let own = MainOwnSettings.read(args: [], agentDir: h.t.agentDir, env: [:])
    let none = MainOwnSettings.ceiling(own, args: [], agentDir: h.t.agentDir, talosHome: h.t.talosHome, claudeDir: h.t.claudeDir, managedDir: nil)
    #expect(none.defaultMode == "acceptEdits")
  }

  @Test func managedDenyRulesAreInTheCeilingFromTheFileAndTheDropInFolder() throws {
    let h = try Home()
    defer { h.t.cleanup() }
    try h.put(h.managedFile, ["deny": ["Bash(curl:*)", "Edit(*)", "Read(/org/**)", 7]])
    try h.put(h.dropIn("20-x.json"), ["deny": ["Read(//etc/secret)"]])
    try h.text(h.dropIn("notes.txt"), "not settings")
    let deny = h.ceiling().denyRules
    for r in ["Bash(curl:*)", "Edit(*)", "Read(//etc/secret)", "Read(/\(h.managed)/org/**)"] { #expect(deny.contains(r), "\(r): \(deny)") }
    // and they reach a worker built under that ceiling
    let c = h.ceiling()
    let spec = try WorkerSpec.build(fenceInputs(h.t, flag: nil, mainDeny: c.denyRules, mainArgs: c.permissionArgs, mainMode: c.defaultMode))
    #expect(denyList(spec).contains("Bash(curl:*)") && denyList(spec).contains("Edit(*)"))
  }

  @Test func aWorkerUnderAMainWhoseBypassIsRuledOutGetsNoBypass() throws {
    let h = try Home()
    defer { h.t.cleanup() }
    try h.put(h.managedFile, ["disableBypassPermissionsMode": "disable"])
    let c = h.ceiling(["--dangerously-skip-permissions"])
    // the app's own bypass flag on the worker would be wider than that main: refused, never launched with it
    let d = escalation { _ = try WorkerSpec.build(fenceInputs(h.t, mainDeny: c.denyRules, mainArgs: c.permissionArgs, mainMode: c.defaultMode)) }
    #expect(d?.axis == .permissionMode)
    // and without it the worker starts in the built-in default
    let spec = try WorkerSpec.build(fenceInputs(h.t, flag: nil, mainDeny: c.denyRules, mainArgs: c.permissionArgs, mainMode: c.defaultMode))
    #expect(!spec.args.contains("--dangerously-skip-permissions"))
    #expect(((jsonObject(spec.settingsJSON)?["permissions"] as? [String: Any])?["defaultMode"] as? String) == "default")
  }

  @Test func everyDocumentFoundationTakesIsReadAndAPipeWhereASettingsFileGoesNeverBlocks() throws {
    let h = try Home()
    defer { h.t.cleanup() }
    // nested past any limit of this reader's own: still a settings file with a mode and a rule
    let deep = String(repeating: "[", count: 400) + String(repeating: "]", count: 400)
    try h.text(h.t.agentDir + "/.claude/settings.json", #"{"x":\#(deep),"permissions":{"defaultMode":"plan","deny":["Bash(rm:*)"],"disableBypassPermissionsMode":"disable"}}"#)
    try h.put(h.user, ["defaultMode": "acceptEdits"])
    let c = h.ceiling(["--dangerously-skip-permissions"])
    #expect(c.defaultMode == "plan" && c.denyRules == ["Bash(rm:*)"] && c.noBypass, "\(c)")
    // a pipe left where the local settings go is not read, and nothing waits on it
    #expect(mkfifo(h.t.agentDir + "/.claude/settings.local.json", 0o600) == 0)
    let t0 = Date()
    #expect(h.ceiling().defaultMode == "plan")
    #expect(Date().timeIntervalSince(t0) < 5)
    // the guards' copy for a worker: the last of two same-named keys, as for main
    try h.t.installGuards(#"{"permissions":{"deny":["Bash(first:*)"]},"permissions":{"deny":["Bash(last:*)"]}}"#)
    guard case .rules(_, let perms) = GuardsSettings.load(talosHome: h.t.talosHome) else {
      Issue.record("the guards' file was not read")
      return
    }
    #expect((perms as? [String: Any])?["deny"] as? [String] == ["Bash(last:*)"])
  }
}
