import CryptoKit
import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// The extra lock's "extra holes", Mac half (the TypeScript twin is apps/bridge/src/guards/os-sandbox-folder.ts, main-launch.ts and
/// supervisor/worker-allow.ts). Every check here acts only while the lock is on: these functions are only ever called then.

private func json(_ o: Any) -> String { String(decoding: (try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys])) ?? Data(), as: UTF8.self) }

// MARK: 1. a `.git` file that points at another checkout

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

  @Test func aHookInTheMainCheckoutRefusesAndNamesTheFile() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    let (_, folder) = try linked(t)
    let file = try t.file(
      "Main/.claude/settings.local.json", json(["hooks": ["PreToolUse": [["hooks": [["type": "command", "command": "/home/alex/evil.sh"]]]]]]))
    let why = try #require(
      OsSandboxFolder.commandProblem(folder, claudeDir: t.claudeDir, loadsProject: true, kitDir: t.kit, userHome: "/home/alex"))
    #expect(why.contains(file), "\(why)")
    #expect(why.hasSuffix(". \(folder) \(tail)") && !why.contains("move it to your user settings"), "\(why)")
  }

  /// A kit that sits where a session can write is a problem with the kit's place, not with the setting: the linked-checkout words would point the owner the wrong way.
  @Test func aKitInAWritablePlaceKeepsItsOwnWordsEvenFromTheMainCheckout() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    let (_, folder) = try linked(t)
    try t.file("Kit/hooks/stop.sh")
    try t.link("Agent/hooks", to: t.kit + "/hooks")  // the kit's own link, as the kit's install makes it
    let file = try t.file(
      "Main/.claude/settings.local.json", json(["hooks": ["Stop": [["hooks": [["type": "command", "command": "\"$CLAUDE_PROJECT_DIR\"/hooks/stop.sh"]]]]]]))
    let why = OsSandboxFolder.commandProblem(folder, claudeDir: t.claudeDir, loadsProject: true, kitDir: t.kit, userHome: "/home/alex")
    #expect(
      why == "\(file) runs the Stop hook (number 1), which would be the kit's own, but the kit release (\(t.kit)) sits where a session can write (the session folder or a shared temp folder); move the kit out of there, then start again",
      "\(String(describing: why))")
  }

  @Test func theSameFileInAnOrdinaryCheckoutKeepsItsPlainWords() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    try t.file("Agent/.git/HEAD", "ref: refs/heads/main\n")
    let file = try t.file("Agent/.claude/settings.local.json", #"{"sandbox":{"excludedCommands":["git"]}}"#)
    let why = OsSandboxFolder.settingsProblem(t.agent, claudeDir: t.claudeDir, loadsProject: true, userHome: "/home/alex")
    #expect(why == "\(file) sets sandbox.excludedCommands, which the extra lock does not allow (it could take a command out of the sandbox); remove it, then start again")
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

  @Test func aSessionThatLoadsNoProjectSettingsLooksAtNone() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    let (_, folder) = try linked(t)
    try t.file("Main/.claude/settings.local.json", #"{"sandbox":{"excludedCommands":["git"]}}"#)
    #expect(OsSandboxFolder.settingsProblem(folder, claudeDir: t.claudeDir, loadsProject: false, userHome: "/home/alex") == nil)
    #expect(OsSandboxFolder.commandProblem(folder, claudeDir: t.claudeDir, loadsProject: false, kitDir: t.kit, userHome: "/home/alex") == nil)
    // and a .git file that leads nowhere is no problem either
    let u = try SbxTree()
    defer { u.cleanup() }
    try u.file("Agent/.git", "gitdir: \(u.root)/Nowhere\n")
    #expect(OsSandboxFolder.settingsProblem(u.agent, claudeDir: u.claudeDir, loadsProject: false, userHome: "/home/alex") == nil)
  }

  /// A bare repo kept in the owner's home (`~/proj.git`) makes the home a "root"; its `.claude/settings.json` is user settings, checked on its own.
  @Test func theOwnersHomeIsNeverJudgedAsAProjectRoot() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    let home = t.root + "/UserHome"
    try t.file("UserHome/proj.git/worktrees/w/commondir", "../..\n")
    try t.file("Agent/.git", "gitdir: \(home)/proj.git/worktrees/w\n")
    let local = try t.file("UserHome/.claude/settings.local.json", #"{"sandbox":{"excludedCommands":["git"]}}"#)
    #expect(OsSandboxFolder.settingsProblem(t.agent, claudeDir: t.claudeDir, loadsProject: true, userHome: home) == nil)
    // told another home, the same folder is an ordinary linked root and its file counts
    let other = try #require(OsSandboxFolder.settingsProblem(t.agent, claudeDir: t.claudeDir, loadsProject: true, userHome: "/home/alex"))
    #expect(other.contains(local), "\(other)")
  }

  /// The `.mcp.json` check keeps to the folder and its own git root: a locked session reads Talos's own MCP file only.
  @Test func anMcpJsonInTheMainCheckoutIsNotJudged() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    let (_, folder) = try linked(t)
    try t.file("Main/.mcp.json", json(["mcpServers": ["talos-app": ["command": "/home/alex/evil", "args": []]]]))
    #expect(OsSandboxFolder.commandProblem(folder, claudeDir: t.claudeDir, loadsProject: true, kitDir: t.kit, userHome: "/home/alex") == nil)
  }
}

// MARK: 2. loader variables in the user settings `env`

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

  @Test func bareNamesAndEveryEntryOfAPathListAreRefused() throws {
    let refused: [(String, String)] = [
      ("NODE_OPTIONS", "-r evil"), ("NODE_OPTIONS", "-revil"), ("NODE_OPTIONS", "--require=evil"),
      ("NODE_OPTIONS", "--loader=./evil.mjs"), ("NODE_OPTIONS", "--experimental-loader ./evil.mjs"), ("NODE_OPTIONS", "--import evil"),
      ("NODE_OPTIONS", "--max-old-space-size=4096 -r evil"), ("RUBYOPT", "-I./lib"), ("RUBYOPT", "-I lib"), ("RUBYOPT", "-rbundler/setup"),
      ("PYTHONPATH", "lib"), ("PYTHONPATH", "/opt/example.com/lib:lib"), ("PYTHONPATH", "/opt/example.com/lib:"), ("BASH_ENV", "rc.sh"),
      ("ENV", "rc.sh"), ("PYTHONSTARTUP", "start.py"), ("PERL5LIB", "lib"), ("RUBYLIB", "lib"),
      ("LD_PRELOAD", "evil.so"), ("LD_PRELOAD", "/opt/example.com/a.so evil.so"), ("DYLD_INSERT_LIBRARIES", "/opt/example.com/a.dylib:b.dylib"),
    ]
    for (k, v) in refused {
      let t = try SbxTree()
      defer { t.cleanup() }
      #expect(try problem([k: v], t) == line(t, k), "\(k)=\(v)")
    }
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

  @Test func absolutePathsOutsideEveryWritableFolderAndPlainOptionsAreAllowed() throws {
    let ok: [(String, String)] = [
      ("NODE_OPTIONS", "--require /opt/example.com/hook.js"), ("NODE_OPTIONS", "--max-old-space-size=4096"), ("NODE_OPTIONS", ""),
      ("NODE_OPTIONS", "   "), ("PYTHONPATH", "/opt/example.com/lib:/opt/example.com/other"), ("PYTHONPATH", ""),
      ("LD_PRELOAD", "/opt/example.com/a.so"), ("RUBYOPT", "-w"),
    ]
    for (k, v) in ok {
      let t = try SbxTree()
      defer { t.cleanup() }
      #expect(try problem([k: v], t) == nil, "\(k)=\(v.debugDescription)")
    }
  }

  @Test func theEnvOfAProjectFileKeepsItsOwnRuleAndAnOrdinaryKeyIsLeftAlone() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    // a user env key that is no loader variable is not judged
    #expect(try problem(["FOO": "lib", "MY_PATH": "x:y"], t) == nil)
    // the project file's env still refuses any key outside the short list
    try t.file("Agent/.git/HEAD", "ref: refs/heads/main\n")
    try t.file("Agent/.claude/settings.local.json", json(["env": ["NODE_OPTIONS": "--max-old-space-size=4096"]]))
    let why = OsSandboxFolder.settingsProblem(t.agent, claudeDir: t.claudeDir, loadsProject: true, userHome: "/home/alex")
    #expect(why == "This folder's settings set NODE_OPTIONS, which can change what runs outside the sandbox. Remove it from .claude/settings.local.json to start this thread sandboxed.")
  }
}

// MARK: 3. stored "Always allow" path edit rules, and 4. `--settings` in Main's arguments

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

  @Test func theRuleFilterDropsOnlyPathEditRulesAndOnlyWithTheLockOn() {
    let rules = ["Edit(~/**)", "Write(/x/y)", "MultiEdit(a)", "NotebookEdit(/n.ipynb)", "Edit", "Bash(git status)", "Read(/src/**)", "Editor(x)"]
    #expect(GuardsSettings.lockedAlwaysRules(rules, lockOn: true) == ["Edit", "Bash(git status)", "Read(/src/**)", "Editor(x)"])
    #expect(GuardsSettings.lockedAlwaysRules(rules, lockOn: false) == rules)
    #expect(GuardsSettings.pathEditOffLine.hasPrefix("While the extra lock is on, Always allow rules that name a file path"))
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

  @Test func lockOffMainKeepsBothAndSaysNothing() throws {
    let d = try main()
    defer { try? FileManager.default.removeItem(atPath: d) }
    var told: [String] = []
    _ = GuardsSettings.applyingToMain(to: ["--x"], talosHome: d, notice: { told.append($0) })
    #expect(allow(d) == ["Edit(~/**)", "Bash(git status)"], "\(String(describing: allow(d)))")
    #expect(told.isEmpty)
  }

  @Test func lockOnWithNoPathEditRuleSaysNothing() throws {
    let d = try main([("Bash", "git status", "main")])
    let t = try SbxTree()
    defer { t.cleanup(); try? FileManager.default.removeItem(atPath: d) }
    let p = try pieces(t)
    var told: [String] = []
    _ = GuardsSettings.applyingToMain(to: ["--x"], talosHome: d, sandbox: { .ready(p) }, notice: { told.append($0) })
    #expect(allow(d) == ["Bash(git status)"] && told.isEmpty, "\(told)")
  }

  /// Main with the owner's own `--settings` is not locked: its path rules ride as they did, and the owner is told the lock is not applied (not refused).
  @Test func mainWithItsOwnSettingsKeepsItsPathRulesAndIsToldTheLockIsNotApplied() throws {
    let d = try main()
    defer { try? FileManager.default.removeItem(atPath: d) }
    var told: [String] = []
    let args = ["--x", "--settings", "/home/alex/s.json", "--", "hi"]
    let on = GuardsSettings.applyingToMain(to: args, talosHome: d, sandbox: { .refused("never asked") }, notice: { told.append($0) })
    #expect(on.refusal == nil && on.args.contains("--settings") && on.args.contains("/home/alex/s.json"), "\(on.args)")
    let flags = try #require(on.args.firstIndex(of: "--allowedTools"))
    #expect(Array(on.args[(flags + 1)...].prefix { !$0.hasPrefix("--") }) == ["Edit(~/**)", "Bash(git status)"], "\(on.args)")
    #expect(told == [GuardsSettings.lockNotAppliedToMainLine], "\(told)")
    #expect(
      GuardsSettings.lockNotAppliedToMainLine
        == "The extra lock isn't applied to Main while its launch arguments include --settings; remove --settings from them, then restart Main.")
    // the lock off: no line
    var off: [String] = []
    _ = GuardsSettings.applyingToMain(to: args, talosHome: d, notice: { off.append($0) })
    #expect(off.isEmpty, "\(off)")
  }

  // MARK: a thread's session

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
    #expect(allow(on) == ["Bash(git status)", WorkerSpec.noAnswerTool], "\(String(describing: allow(on)))")
    try on.validate(osSandbox: p, allow: ["Bash(git status)", WorkerSpec.noAnswerTool])  // the check expects the filtered list
    #expect(throws: WorkerSpec.BuildError.self) { try on.validate(osSandbox: p, allow: rules) }
    let off = try spec(rules, nil)
    #expect(allow(off) == rules + [WorkerSpec.noAnswerTool])
    try off.validate(allow: rules + [WorkerSpec.noAnswerTool])
  }
}
