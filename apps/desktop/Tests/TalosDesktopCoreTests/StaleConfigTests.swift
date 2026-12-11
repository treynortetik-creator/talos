import Foundation
import Testing

@testable import TalosDesktopCore

// #1362: a desktop.json whose agent folder is gone sends the app back to setup and keeps the old file. Scratch dirs only.

@Suite("A desktop.json whose agent folder is gone", .serialized)
struct StaleConfigTests {
  private final class Scratch {
    let root = NSTemporaryDirectory() + "talos-stale-config-\(UUID().uuidString)"
    var config: String { root + "/Support/desktop.json" }
    var home: String { root + "/home" }
    init() throws { try FileManager.default.createDirectory(atPath: root + "/Support", withIntermediateDirectories: true) }
    deinit { try? FileManager.default.removeItem(atPath: root) }
    func write(agentDir: String?, to path: String? = nil) throws {
      let body = agentDir.map { "{\"agent_dir\": \"\($0)\"}" } ?? "{}"
      try body.write(toFile: path ?? config, atomically: true, encoding: .utf8)
    }
    func exists(_ p: String) -> Bool { FileManager.default.fileExists(atPath: p) }
    /// 10 December 2026, midday UTC: the date the backups are named by.
    let now = Date(timeIntervalSince1970: 1_796_904_000)
    func start() -> (config: DesktopConfig, hasFile: Bool, unreadable: Bool) {
      StaleConfig.startup(path: config, home: home, store: MemoryStore(), now: now)
    }
    func old(_ n: Int = 1) -> String { root + "/Support/desktop-old-2026-12-10" + (n > 1 ? "-\(n)" : "") + ".json" }
    func mkdir(_ p: String) throws { try FileManager.default.createDirectory(atPath: p, withIntermediateDirectories: true) }
    /// A config whose agent folder exists, with `extra` JSON members added (no leading comma).
    func writeValid(_ extra: String = "") throws {
      try mkdir(root + "/agent")
      try "{\"agent_dir\": \"\(root)/agent\"\(extra.isEmpty ? "" : ", " + extra)}".write(toFile: config, atomically: true, encoding: .utf8)
    }
  }

  @Test func aMissingAgentFolderMeansNotConfiguredAndTheFileIsKept() throws {
    let s = try Scratch()
    try s.write(agentDir: s.root + "/gone")
    let before = try String(contentsOfFile: s.config, encoding: .utf8)
    let r = s.start()
    #expect(!r.hasFile && !r.unreadable)
    #expect(!s.exists(s.config))
    #expect(try String(contentsOfFile: s.old(), encoding: .utf8) == before)
  }

  @Test func anAgentPathThatIsAFileCountsAsGone() throws {
    let s = try Scratch()
    try "x".write(toFile: s.root + "/afile", atomically: true, encoding: .utf8)
    try s.write(agentDir: s.root + "/afile")
    #expect(!s.start().hasFile)
    #expect(s.exists(s.old()))
  }

  @Test func aTildeAgentFolderIsReadAgainstTheGivenHome() throws {
    let s = try Scratch()
    try FileManager.default.createDirectory(atPath: s.home + "/agent", withIntermediateDirectories: true)
    try s.write(agentDir: "~/agent")
    #expect(s.start().hasFile)
    #expect(s.exists(s.config))
  }

  @Test func anExistingAgentFolderLeavesTheFileUntouched() throws {
    let s = try Scratch()
    try FileManager.default.createDirectory(atPath: s.root + "/agent", withIntermediateDirectories: true)
    try s.write(agentDir: s.root + "/agent")
    let before = try Data(contentsOf: URL(fileURLWithPath: s.config))
    let r = s.start()
    #expect(r.hasFile && !r.unreadable && r.config.agentDir == s.root + "/agent")
    #expect(try Data(contentsOf: URL(fileURLWithPath: s.config)) == before)
    #expect(!s.exists(s.old()))
  }

  @Test func noFileIsSetupAsBefore() throws {
    let s = try Scratch()
    let r = s.start()
    #expect(!r.hasFile && !r.unreadable)
    #expect(!s.exists(s.old()))
  }

  @Test func anUnreadableFileKeepsItsOwnHandling() throws {
    let s = try Scratch()
    try "not json".write(toFile: s.config, atomically: true, encoding: .utf8)
    let r = s.start()
    #expect(r.hasFile && r.unreadable)
    #expect(s.exists(s.config))
    #expect(!s.exists(s.old()))
  }

  @Test func anEarlierBackupIsNeverReplaced() throws {
    let s = try Scratch()
    let dir = s.root + "/Support/"
    try "first".write(toFile: dir + "desktop-old-2026-12-10.json", atomically: true, encoding: .utf8)
    try s.write(agentDir: s.root + "/gone")
    #expect(!s.start().hasFile)
    #expect(try String(contentsOfFile: dir + "desktop-old-2026-12-10.json", encoding: .utf8) == "first")
    #expect(s.exists(dir + "desktop-old-2026-12-10-2.json"))
    // and a third time
    try s.write(agentDir: s.root + "/gone")
    #expect(!s.start().hasFile)
    #expect(s.exists(dir + "desktop-old-2026-12-10-3.json"))
    #expect(try String(contentsOfFile: dir + "desktop-old-2026-12-10-2.json", encoding: .utf8).contains("gone"))
  }

  // MARK: the rest of the checks (#1362, audit A3 / A16)

  @Test func theBackupIsNamedByTheDate() throws {
    let s = try Scratch()
    try s.write(agentDir: s.root + "/gone")
    #expect(!s.start().hasFile)
    #expect(s.exists(s.old()), "desktop-old-2026-12-10.json")
  }

  @Test func aClaudePathThatIsNotThereSetsTheFileAside() throws {
    let s = try Scratch()
    try s.writeValid("\"claude_path\": \"\(s.root)/bin/claude\"")
    #expect(!s.start().hasFile)
    #expect(s.exists(s.old()))
  }

  @Test func aClaudePathThatIsNotExecutableSetsTheFileAside() throws {
    let s = try Scratch()
    try s.mkdir(s.root + "/bin")
    try "#!/bin/sh\n".write(toFile: s.root + "/bin/claude", atomically: true, encoding: .utf8)  // written 0644: not executable
    try s.writeValid("\"claude_path\": \"\(s.root)/bin/claude\"")
    #expect(!s.start().hasFile)
  }

  @Test func anExecutableClaudePathKeepsTheFile() throws {
    let s = try Scratch()
    try s.mkdir(s.root + "/bin")
    try "#!/bin/sh\n".write(toFile: s.root + "/bin/claude", atomically: true, encoding: .utf8)
    chmod(s.root + "/bin/claude", 0o755)
    try s.writeValid("\"claude_path\": \"\(s.root)/bin/claude\"")
    #expect(s.start().hasFile)
  }

  @Test func autoAndABareClaudeNameAreNotJudgedAtLaunch() throws {
    // a Finder-launched app has a bare PATH, so "claude" cannot be looked up here; only a path that names a place is checked
    for value in ["auto", "claude", ""] {
      let s = try Scratch()
      try s.writeValid("\"claude_path\": \"\(value)\"")
      #expect(s.start().hasFile, "claude_path \(value)")
    }
  }

  @Test func aTalosAppHomeThatIsGoneSetsTheFileAside() throws {
    let s = try Scratch()
    try s.writeValid("\"env\": {\"TALOS_APP_HOME\": \"\(s.root)/no-home\"}")
    #expect(!s.start().hasFile)
    #expect(s.exists(s.old()))
  }

  @Test func aTalosAppHomeThatExistsKeepsTheFile() throws {
    let s = try Scratch()
    try s.mkdir(s.root + "/home-b")
    try s.writeValid("\"env\": {\"TALOS_APP_HOME\": \"\(s.root)/home-b\"}")
    #expect(s.start().hasFile)
  }

  @Test func noTalosAppHomeInTheEnvIsFine() throws {
    let s = try Scratch()
    try s.writeValid("\"env\": {\"OTHER\": \"x\"}")
    #expect(s.start().hasFile)
  }

  // The stamp. Nothing before this change ever wrote `setup_by` (no commit of the repository does), so every working 0.1.x file has none:
  // a missing stamp must not send an upgrading owner back to setup. Only a stamp that is there and wrong counts.
  @Test func aFileWithoutAStampIsKept() throws {
    let s = try Scratch()
    try s.writeValid()
    #expect(s.start().hasFile)
    #expect(!s.exists(s.old()))
  }

  @Test func aStampWithAVersionIsKept() throws {
    let s = try Scratch()
    try s.writeValid("\"setup_by\": {\"app_version\": \"0.1.19\", \"at\": \"2026-12-10T12:00:00Z\"}")
    #expect(s.start().hasFile)
  }

  @Test func aStampThatIsNotAnObjectWithAVersionSetsTheFileAside() throws {
    for bad in ["\"yes\"", "{}", "{\"app_version\": \"\"}", "{\"app_version\": 7}", "{\"app_version\": \"banana\"}", "null"] {
      let s = try Scratch()
      try s.writeValid("\"setup_by\": \(bad)")
      #expect(!s.start().hasFile, "setup_by \(bad)")
    }
  }

  @Test func theStampIsWrittenBesideTheOtherKeysAndRead() throws {
    let s = try Scratch()
    try s.writeValid("\"sdk_default\": true")
    #expect(SetupStamp.write(version: "0.1.19", at: s.now, atPath: s.config) == .written)
    let o = try #require(
      try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: s.config))) as? [String: Any])
    let stamp = try #require(o["setup_by"] as? [String: Any])
    #expect(stamp["app_version"] as? String == "0.1.19")
    #expect(stamp["at"] as? String == "2026-12-10T12:00:00Z")
    #expect(o["sdk_default"] as? Bool == true && o["agent_dir"] != nil, "the other keys stay")
    #expect(try SetupStamp.read(Data(contentsOf: URL(fileURLWithPath: s.config))) == .valid(version: "0.1.19"))
    #expect(s.start().hasFile)
  }

  @Test func stampingWithoutAFileDoesNotCreateOne() throws {
    let s = try Scratch()
    #expect(SetupStamp.write(version: "0.1.19", at: s.now, atPath: s.config) == .noFile)
    #expect(!s.exists(s.config))
  }

  @Test func afterTheFileIsSetAsideSetupShows() throws {
    let s = try Scratch()
    try s.write(agentDir: s.root + "/gone")
    let r = s.start()
    #expect(OnboardingMarker.isNeeded(configured: r.hasFile, pending: false), "the menu's Set up Talos… opens the setup screens")
  }

  @Test func theMenuLookSetsAStaleFileAsideAtTheClick() throws {
    // the app may have been running when the folder went: the click looks again, and the file goes before the screens open
    let s = try Scratch()
    try s.writeValid()
    #expect(StaleConfig.setAside(configPath: s.config, home: s.home, now: s.now) == nil)
    try FileManager.default.removeItem(atPath: s.root + "/agent")
    #expect(StaleConfig.setAside(configPath: s.config, home: s.home, now: s.now) == s.old())
  }

  // MARK: a path that cannot be judged is left alone (review round)

  @Test func aHomeOnAVolumeThatIsNotMountedIsNotStale() throws {
    let s = try Scratch()
    try s.writeValid("\"env\": {\"TALOS_APP_HOME\": \"/Volumes/TalosNoSuchVolume-7f3a/talos-home\"}")
    #expect(s.start().hasFile)
  }

  @Test func anAgentFolderOnAVolumeThatIsNotMountedIsNotStale() throws {
    let s = try Scratch()
    try s.write(agentDir: "/Volumes/TalosNoSuchVolume-7f3a/agent")
    #expect(s.start().hasFile)
  }

  @Test func aHomeBehindAFolderWeMayNotOpenIsNotStale() throws {
    let s = try Scratch()
    try s.mkdir(s.root + "/locked")
    try s.writeValid("\"env\": {\"TALOS_APP_HOME\": \"\(s.root)/locked/home\"}")
    chmod(s.root + "/locked", 0o000)
    defer { chmod(s.root + "/locked", 0o755) }
    #expect(s.start().hasFile, "permission denied says nothing about the folder")
  }

  @Test func aHomeThatIsAFileIsStale() throws {
    let s = try Scratch()
    try "x".write(toFile: s.root + "/afile", atomically: true, encoding: .utf8)
    try s.writeValid("\"env\": {\"TALOS_APP_HOME\": \"\(s.root)/afile\"}")
    #expect(!s.start().hasFile)
  }
}
