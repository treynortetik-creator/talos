import CryptoKit
import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// The extra lock's "extra holes", Mac half (the TypeScript twin is apps/bridge/src/guards/os-sandbox-folder.ts, main-launch.ts and
/// supervisor/worker-allow.ts). Every check here acts only while the lock is on: these functions are only ever called then.

private func json(_ o: Any) -> String { String(decoding: (try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys])) ?? Data(), as: UTF8.self) }

@Suite("Extra lock: a .git file that leads to another checkout")
struct OsSandboxLinkedCheckoutTests {
  /// A session folder (`Agent`) whose `.git` file names a worktree entry of `Main`, with `commondir` ../.. (the main checkout's `.git`).
  func linked(_ t: SbxTree) throws -> (main: String, folder: String) {
    let main = t.root + "/Main"
    try t.file("Main/.git/worktrees/w/commondir", "../..\n")
    try t.file("Agent/.git", "gitdir: \(main)/.git/worktrees/w\n")
    return (main, t.agent)
  }

  let tail = "is a linked checkout, and the setting is in its main checkout; change it there, use a normal checkout, or turn the extra lock off."

  @Test func aSandboxKeyInTheMainCheckoutsLocalSettingsRefusesTheStart() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    let (main, folder) = try linked(t)
    let file = try t.file("Main/.claude/settings.local.json", #"{"sandbox":{"excludedCommands":["git"]}}"#)
    let why = try #require(OsSandboxFolder.settingsProblem(folder, claudeDir: t.claudeDir, loadsProject: true, userHome: "/home/alex"))
    #expect(why.contains(file), "\(why)")
    #expect(why.hasSuffix(". \(folder) \(tail)"), "\(why)")
    #expect(!why.contains("remove"), "never tell the owner to remove anything: \(why)")
    _ = main
  }

  @Test func aGitFileNamingNothingAndAGitLinkAreRefusedWithoutTellingTheOwnerToRemoveThem() throws {
    let missing = try SbxTree()
    defer { missing.cleanup() }
    try missing.file("Agent/.git", "gitdir: \(missing.root)/Nowhere/.git/worktrees/w\n")
    let a = try #require(OsSandboxFolder.settingsProblem(missing.agent, claudeDir: missing.claudeDir, loadsProject: true, userHome: "/home/alex"))
    #expect(
      a == "\(missing.agent) is a linked checkout Talos can't follow (\(missing.agent)/.git names a repository that cannot be followed); use a normal checkout or turn the extra lock off.",
      "\(a)")
    let sym = try SbxTree()
    defer { sym.cleanup() }
    try sym.link("Agent/.git", to: sym.root + "/Elsewhere")
    let b = try #require(OsSandboxFolder.settingsProblem(sym.agent, claudeDir: sym.claudeDir, loadsProject: true, userHome: "/home/alex"))
    #expect(
      b == "\(sym.agent) is a linked checkout Talos can't follow (\(sym.agent)/.git is a link); use a normal checkout or turn the extra lock off.", "\(b)")
    // the hook check says the same
    let c = try #require(OsSandboxFolder.commandProblem(sym.agent, claudeDir: sym.claudeDir, loadsProject: true, kitDir: sym.kit, userHome: "/home/alex"))
    #expect(c == b && !c.contains("remove"))
  }
}

@Suite("Extra lock: loader variables in the user settings env")
struct OsSandboxUserEnvTests {
  func problem(_ env: [String: Any], _ t: SbxTree) throws -> String? {
    try t.file("UserHome/.claude/settings.json", json(["env": env]))
    return OsSandboxFolder.settingsProblem(t.agent, claudeDir: t.claudeDir, loadsProject: false, userHome: "/home/alex")
  }

  func line(_ t: SbxTree, _ key: String) -> String {
    "\(t.claudeDir)/settings.json sets env \(key) to a path the extra lock cannot allow (it must be an absolute path outside the session folder and every folder a session can write); change it, then start again"
  }

  @Test func aRelativeRequireInNodeOptionsIsRefusedAndNamesTheKey() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    #expect(try problem(["NODE_OPTIONS": "--require ./hook.js"], t) == line(t, "NODE_OPTIONS"))
  }

  @Test func aPathTheSessionCanWriteIsRefused() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    #expect(try problem(["PYTHONPATH": t.agent + "/lib"], t) == line(t, "PYTHONPATH"))
    let u = try SbxTree()
    defer { u.cleanup() }
    #expect(try problem(["BASH_ENV": "/tmp/rc.sh"], u) == line(u, "BASH_ENV"))
    let v = try SbxTree()
    defer { v.cleanup() }
    #expect(try problem(["NODE_OPTIONS": "--require /private/tmp/hook.js"], v) == line(v, "NODE_OPTIONS"))
  }
}

@Suite("Extra lock: stored path edit rules and Main's own --settings")
struct OsSandboxPathEditRulesTests {
  static let stored: [(String, String, String)] = [("Edit", "~/**", "main"), ("Bash", "git status", "main")]

  func main(_ rules: [(String, String, String)] = stored) throws -> String {
    try MainAlwaysRulesTests().home(rules, granted: rules, guards: "{}")
  }

  func pieces(_ t: SbxTree) throws -> OsSandbox.Pieces {
    try t.protectedHome()
    return try OsSandbox.settings(.init(talosHome: t.home, userHome: t.root + "/UserHome", folder: t.agent, claudeDir: t.claudeDir))
  }

  func allow(_ launch: String) -> [String]? {
    let d = FileManager.default.contents(atPath: GuardsSettings.mainLaunchPath(talosHome: launch))
    return ((d.flatMap(SettingsJSON.object)?["permissions"] as? [String: Any])?["allow"]) as? [String]
  }

  @Test func lockOnMainsSettingsFileHoldsOnlyTheBashRuleAndTheNoticeComesOnce() throws {
    let d = try main()
    let t = try SbxTree()
    defer { t.cleanup(); try? FileManager.default.removeItem(atPath: d) }
    let p = try pieces(t)
    var told: [String] = []
    let r = GuardsSettings.applyingToMain(to: ["--x"], talosHome: d, sandbox: { .ready(p) }, notice: { told.append($0) })
    #expect(r.refusal == nil, "\(String(describing: r.refusal))")
    #expect(allow(d) == ["Bash(git status)"], "\(String(describing: allow(d)))")
    #expect(told == [GuardsSettings.pathEditOffLine], "\(told)")
  }

  func spec(_ rules: [String], _ p: OsSandbox.Pieces?) throws -> WorkerSpec {
    var i = WorkerAlwaysRulesTests().inputs(rules)
    i.osSandbox = p
    return try WorkerSpec.build(i)
  }

  func allow(_ s: WorkerSpec) -> [String]? { (jsonObject(s.settingsJSON)?["permissions"] as? [String: Any])?["allow"] as? [String] }

  @Test func aThreadSpecBuiltBothWaysMatchesWhatTheCheckExpects() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    let p = try pieces(t)
    let rules = ["Edit(~/**)", "Bash(git status)"]
    let on = try spec(rules, p)
    #expect(allow(on) == ["Bash(git status)"] + WorkerSpec.noteTools, "\(String(describing: allow(on)))")
    try on.validate(osSandbox: p, allow: ["Bash(git status)"] + WorkerSpec.noteTools)  // the check expects the filtered list
    #expect(throws: WorkerSpec.BuildError.self) { try on.validate(osSandbox: p, allow: rules) }
    let off = try spec(rules, nil)
    #expect(allow(off) == rules + WorkerSpec.noteTools)
    try off.validate(allow: rules + WorkerSpec.noteTools)
  }
}
