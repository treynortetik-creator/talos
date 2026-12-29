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
    let now = Date(timeIntervalSince1970: 1_796_904_000)
    func start() -> (config: DesktopConfig, hasFile: Bool, unreadable: Bool) {
      StaleConfig.startup(path: config, home: home, store: MemoryStore(), now: now)
    }
    func old(_ n: Int = 1) -> String { root + "/Support/desktop-old-2026-12-10" + (n > 1 ? "-\(n)" : "") + ".json" }
    func mkdir(_ p: String) throws { try FileManager.default.createDirectory(atPath: p, withIntermediateDirectories: true) }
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

  // MARK: a path that cannot be judged is left alone (review round)

  @Test func aHomeOnAVolumeThatIsNotMountedIsNotStale() throws {
    let s = try Scratch()
    try s.writeValid("\"env\": {\"TALOS_APP_HOME\": \"/Volumes/TalosNoSuchVolume-7f3a/talos-home\"}")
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
}
