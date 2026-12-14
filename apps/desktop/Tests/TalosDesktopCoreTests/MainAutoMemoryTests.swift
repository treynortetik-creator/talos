import Foundation
import Testing
import TalosTestSupport
@testable import TalosDesktopCore

/// Main's auto-memory as thread sessions mirror it. The TypeScript side is apps/bridge/src/supervisor/main-auto-memory.ts, and
/// every case here is one of its rules; swift-parity.test.ts pins the constants.
@Suite("Main auto-memory (Swift twin of main-auto-memory.ts)")
struct MainAutoMemoryTests {
  let home = "/home/alex"
  let claude = "/home/alex/.claude"
  let agent = "/home/alex/agent"

  /// A disk made of a table of file texts; the agent folder is its own project folder.
  func disk(_ files: [String: String], project: String? = nil) -> MainAutoMemory.Disk {
    MainAutoMemory.Disk(read: { files[$0] }, real: { $0 }, projectFolder: { project ?? $0 })
  }

  func resolve(_ files: [String: String] = [:], args: [String] = [], env: [String: String] = [:], project: String? = nil) -> MainAutoMemory? {
    MainAutoMemory.resolve(claudeDir: claude, agentDir: agent, home: home, args: args, env: env, disk: disk(files, project: project))
  }

  let user = "/home/alex/.claude/settings.json"
  let project = "/home/alex/agent/.claude/settings.json"
  let local = "/home/alex/agent/.claude/settings.local.json"

  @Test func noSettingsGivesClaudeCodesDefaultFolderForTheAgentFolder() {
    #expect(resolve() == MainAutoMemory(enabled: true, directory: "/home/alex/.claude/projects/-home-alex-agent/memory"))
  }

  @Test func mainsOwnAbsoluteFolderIsUsed() {
    #expect(resolve([user: #"{"autoMemoryDirectory":"/home/alex/mem"}"#]) == MainAutoMemory(enabled: true, directory: "/home/alex/mem"))
  }

  @Test func aTildeSlashFolderIsUnderTheHomeFolder() {
    #expect(resolve([user: #"{"autoMemoryDirectory":"~/notes/mem"}"#])?.directory == "/home/alex/notes/mem")
    #expect(resolve([user: #"{"autoMemoryDirectory":"~/notes/mem/"}"#])?.directory == "/home/alex/notes/mem/", "path.join keeps a trailing slash")
  }

  @Test func aRelativeFolderIsIgnoredNotGuessed() {
    #expect(resolve([user: #"{"autoMemoryDirectory":"mem"}"#]) == nil)
    #expect(resolve([user: #"{"autoMemoryDirectory":"../mem"}"#]) == nil)
  }

  @Test func aBareTildeAndAnEmptyValueMeanTheDefault() {
    let d = MainAutoMemory(enabled: true, directory: "/home/alex/.claude/projects/-home-alex-agent/memory")
    #expect(resolve([user: #"{"autoMemoryDirectory":"~"}"#]) == d)
    #expect(resolve([user: #"{"autoMemoryDirectory":""}"#]) == d)
    #expect(resolve([user: #"{"autoMemoryDirectory":7}"#]) == d)
  }

  @Test func enabledFalseGivesJustThatAndNoFolder() {
    let r = resolve([user: #"{"autoMemoryEnabled":false,"autoMemoryDirectory":"/home/alex/mem"}"#])
    #expect(r == MainAutoMemory(enabled: false, directory: nil))
    #expect(r?.settingsKeys.count == 1)
  }

  @Test func aNumberIsNotABoolean() {
    #expect(resolve([user: #"{"autoMemoryEnabled":0}"#])?.enabled == true)
  }

  @Test func theFirstScopeThatSetsAKeyWins() {
    // flag settings, then local, project, user
    let flag = #"{"autoMemoryDirectory":"/home/alex/flag"}"#
    let all = [local: #"{"autoMemoryDirectory":"/home/alex/local"}"#, user: #"{"autoMemoryDirectory":"/home/alex/user"}"#]
    #expect(resolve(all, args: ["--settings", flag])?.directory == "/home/alex/flag")
    #expect(resolve(all)?.directory == "/home/alex/local")
    #expect(resolve([user: #"{"autoMemoryDirectory":"/home/alex/user"}"#])?.directory == "/home/alex/user")
    // the two keys are decided apart: a higher file's enabled:false wins over a lower file's folder
    #expect(resolve([local: #"{"autoMemoryEnabled":false}"#, user: #"{"autoMemoryDirectory":"/home/alex/user"}"#])?.enabled == false)
    // and a higher file that sets only the folder does not stop a lower enabled:false
    #expect(resolve([local: #"{"autoMemoryDirectory":"/home/alex/local"}"#, user: #"{"autoMemoryEnabled":false}"#])?.enabled == false)
  }

  @Test func theProjectSettingsFolderIsIgnoredButItsSwitchCounts() {
    #expect(resolve([project: #"{"autoMemoryDirectory":"/home/alex/proj"}"#])?.directory == "/home/alex/.claude/projects/-home-alex-agent/memory")
    #expect(resolve([project: #"{"autoMemoryEnabled":false}"#])?.enabled == false)
  }

  @Test func aScopeMainsSettingSourcesLeaveOutIsSkipped() {
    let files = [local: #"{"autoMemoryDirectory":"/home/alex/local"}"#, user: #"{"autoMemoryDirectory":"/home/alex/user"}"#]
    #expect(resolve(files, args: ["--setting-sources", "user"])?.directory == "/home/alex/user")
    #expect(resolve(files, args: ["--setting-sources=local"])?.directory == "/home/alex/local")
    #expect(resolve(files, args: ["--restricted"])?.directory == "/home/alex/.claude/projects/-home-alex-agent/memory")
    #expect(resolve(files, env: ["CLAUDE_CODE_RESTRICTED": "yes"])?.directory == "/home/alex/.claude/projects/-home-alex-agent/memory")
  }

  @Test func theFlagSettingsAreInlineJsonOrAFileRelativeToMainsFolder() {
    #expect(resolve(args: ["--settings", #"  {"autoMemoryDirectory":"/home/alex/a"} "#])?.directory == "/home/alex/a")
    #expect(resolve(["/home/alex/agent/cfg/s.json": #"{"autoMemoryDirectory":"/home/alex/b"}"#], args: ["--settings", "cfg/s.json"])?.directory == "/home/alex/b")
    #expect(resolve(["/home/alex/x.json": #"{"autoMemoryDirectory":"/home/alex/c"}"#], args: ["--settings=/home/alex/x.json"])?.directory == "/home/alex/c")
    // not JSON, or not an object: skipped like a missing file
    #expect(resolve([user: "{nope", local: "[]"])?.directory == "/home/alex/.claude/projects/-home-alex-agent/memory")
    // after `--` it is the prompt, not a flag
    #expect(resolve(args: ["--", "--settings", #"{"autoMemoryEnabled":false}"#])?.enabled == true)
  }

  @Test func theDefaultIsNamedAfterTheProjectFolder() {
    #expect(resolve(project: "/home/alex/repo")?.directory == "/home/alex/.claude/projects/-home-alex-repo/memory")
  }

  @Test func theSlugReplacesEveryUtf16UnitThatIsNotAnAsciiLetterOrDigit() {
    #expect(MainAutoMemory.slug("/home/alex/my project_v1.2") == "-home-alex-my-project-v1-2")
    #expect(MainAutoMemory.slug("/a/é") == "-a--")
    #expect(MainAutoMemory.slug("/a/😀") == "-a---", "a character outside the BMP is two units, as in the TypeScript regex")
  }

  @Test func aNameLongerThanTwoHundredIsNotDerived() {
    let ok = "/" + String(repeating: "a", count: 199)
    let long = "/" + String(repeating: "a", count: 200)
    #expect(resolve(project: ok)?.directory?.hasSuffix("/memory") == true)
    #expect(resolve(project: long) == nil)
  }

  @Test func theDefaultFolderIsJoinedAsNodeJoinsIt() {
    #expect(MainAutoMemory.resolve(claudeDir: "/home/alex/.claude/", agentDir: agent, home: home, disk: disk([:]))?.directory
      == "/home/alex/.claude/projects/-home-alex-agent/memory")
    #expect(MainAutoMemory.join("/a/b", "../c", "./d") == "/a/c/d")
    #expect(MainAutoMemory.join("/a", "/b/") == "/a/b/")
  }

  @Test func theSettingsKeysAreBothKeysOrJustTheSwitch() {
    let on = MainAutoMemory(enabled: true, directory: "/home/alex/m").settingsKeys
    #expect(on["autoMemoryEnabled"] as? Bool == true && on["autoMemoryDirectory"] as? String == "/home/alex/m")
    #expect(MainAutoMemory(enabled: false, directory: nil).settingsKeys["autoMemoryDirectory"] == nil)
  }

  // MARK: the real disk

  @Test func aLinkedWorktreeIsNamedAfterTheMainCheckoutAndASubmoduleAfterItself() throws {
    let root = try TestTemp.real(TestTemp.base) + "/talos-automem-" + UUID().uuidString
    try FileManager.default.createDirectory(atPath: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: root) }
    let fm = FileManager.default
    let main = root + "/main", wt = root + "/wt", sub = root + "/sub"
    for d in [main + "/.git/worktrees/wt", wt, sub, main + "/.git/modules/sub"] { try fm.createDirectory(atPath: d, withIntermediateDirectories: true) }
    try "../..\n".write(toFile: main + "/.git/worktrees/wt/commondir", atomically: true, encoding: .utf8)
    try "gitdir: \(main)/.git/worktrees/wt\n".write(toFile: wt + "/.git", atomically: true, encoding: .utf8)
    try "gitdir: \(main)/.git/modules/sub\n".write(toFile: sub + "/.git", atomically: true, encoding: .utf8)
    #expect(MainAutoMemory.projectFolder(wt) == MainOwnSettings.real(main))
    #expect(MainAutoMemory.projectFolder(sub) == MainOwnSettings.real(sub))
    #expect(MainAutoMemory.projectFolder(main) == MainOwnSettings.real(main))
    #expect(MainAutoMemory.projectFolder(root + "/not-a-repo") == root + "/not-a-repo")
  }
}

@Suite("Auto-continue at the usage limit (config.json)")
struct AutoContinueAtLimitTests {
  func on(_ s: String?) -> Bool { AutoContinueAtLimit.on(configJSON: s.map { Data($0.utf8) }) }

  @Test func aBooleanIsWhatItSaysAndEverythingElseIsTheDefaultOn() {
    #expect(on(#"{"auto_continue_at_limit":false}"#) == false)
    #expect(on(#"{"auto_continue_at_limit":true}"#) == true)
    for junk in [nil, "{", "[]", "{}", #"{"auto_continue_at_limit":0}"#, #"{"auto_continue_at_limit":"false"}"#, #"{"auto_continue_at_limit":null}"#] {
      #expect(on(junk) == true, "\(String(describing: junk))")
    }
  }
}

@Suite("The worker's settings carry Main's auto-memory and the usage-limit switch")
struct WorkerSpecMemoryTests {
  func inputs() -> WorkerSpec.Inputs {
    WorkerSpec.Inputs(
      threadId: "trip", claudePath: "/usr/local/bin/claude", baseEnv: ["PATH": "/usr/bin:/bin", "HOME": "/home/alex"],
      talosHome: "/home/alex/.talos", agentDir: "/home/alex/agent", permissionHook: testHook,
      sessionId: "6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41", resume: false, nonce: "n0nce-0123456789abcdef")
  }

  func settings(_ i: WorkerSpec.Inputs) throws -> [String: Any] {
    let s = try WorkerSpec.build(i)
    try s.validate()
    return try #require(try JSONSerialization.jsonObject(with: Data(s.settingsJSON.utf8)) as? [String: Any])
  }

  @Test func theFolderAndTheSwitchAreWrittenAsTheBridgeWritesThem() throws {
    var i = inputs()
    i.autoMemory = MainAutoMemory(enabled: true, directory: "/home/alex/.claude/projects/-home-alex-agent/memory")
    let j = try settings(i)
    #expect(j["autoMemoryEnabled"] as? Bool == true)
    #expect(j["autoMemoryDirectory"] as? String == "/home/alex/.claude/projects/-home-alex-agent/memory")
    #expect(j["autoContinueAtUsageLimit"] as? Bool == true)
  }

  @Test func turningOffOneThreadStopsItsNameLookupAndAutoMemory() throws {
    var i = inputs()
    i.memory = false
    i.autoMemory = MainAutoMemory(enabled: true, directory: "/home/alex/shared")
    let j = try settings(i)
    #expect(j["autoMemoryEnabled"] as? Bool == false)
    #expect(j["autoMemoryDirectory"] == nil)
    #expect(try WorkerSpec.build(i).env["TALOS_MEMORY_REFLEX_OFF"] == "1")
  }

  @Test func memoryOnWithMainsSettingUnknownWritesTheSwitchOff() throws {
    var i = inputs()
    i.memory = true
    i.autoMemory = nil
    let j = try settings(i)
    #expect(j["autoMemoryEnabled"] as? Bool == false, "no private second memory in the thread's own folder")
    #expect(j["autoMemoryDirectory"] == nil)
  }

  @Test func memoryOnWithMainsSettingKnownKeepsTheMergedKeys() throws {
    var i = inputs()
    i.memory = true
    i.autoMemory = MainAutoMemory(enabled: true, directory: "/home/alex/shared")
    let j = try settings(i)
    #expect(j["autoMemoryEnabled"] as? Bool == true)
    #expect(j["autoMemoryDirectory"] as? String == "/home/alex/shared")
  }

  @Test func memoryOffWritesTheSwitchOffWhateverMainHas() throws {
    var i = inputs()
    i.memory = false
    i.autoMemory = nil
    #expect(try settings(i)["autoMemoryEnabled"] as? Bool == false)
  }

  @Test func aMainWithMemoryOffGivesJustTheSwitch() throws {
    var i = inputs()
    i.autoMemory = MainAutoMemory(enabled: false, directory: nil)
    let j = try settings(i)
    #expect(j["autoMemoryEnabled"] as? Bool == false)
    #expect(j["autoMemoryDirectory"] == nil)
  }

  @Test func aFolderThatCouldNotBeToldTurnsMemoryOffAndTheUsageSwitchStays() throws {
    let j = try settings(inputs())
    // B6: this used to expect the key left out; unknown now means false
    #expect(j["autoMemoryEnabled"] as? Bool == false && j["autoMemoryDirectory"] == nil)
    #expect(j["autoContinueAtUsageLimit"] as? Bool == true, "always written: a missing key reads as on")
  }

  @Test func theUsageSwitchIsWrittenFalseWhenTheOwnerTurnedItOff() throws {
    var i = inputs()
    i.autoContinueAtLimit = false
    #expect(try settings(i)["autoContinueAtUsageLimit"] as? Bool == false)
  }
}
