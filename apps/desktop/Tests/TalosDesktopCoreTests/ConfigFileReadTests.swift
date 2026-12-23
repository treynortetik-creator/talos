import Foundation
import Testing

@testable import TalosDesktopCore
import TalosTestSupport

/// `ConfigFile.read` tells "no desktop.json" (not set up: the defaults) from "a desktop.json this build cannot read" (never the
/// defaults). Every case goes through the real decoder on a real file.
@Suite("desktop.json: missing is not unreadable")
struct ConfigFileReadTests {
  private func scratch() throws -> String {
    let dir = (TestTemp.base as NSString).appendingPathComponent("talos-cfgread-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    return dir
  }

  @Test func aSavedConfigIsLoadedAsItWasSaved() throws {
    let dir = try scratch()
    defer { try? FileManager.default.removeItem(atPath: dir) }
    var c = DesktopConfig.defaults
    c.agentDir = "/home/alex/agent"
    c.autoRestart = false
    try ConfigFile.save(c, to: dir + "/desktop.json")
    #expect(ConfigFile.read(dir + "/desktop.json") == .loaded(c))
  }

  @Test(arguments: [
    "{ \"agent_dir\": \"/home/alex/agent\", ",  // cut short: not JSON
    "not json at all",
    "{\"agent_dir\": 5}",  // a value of the wrong kind
    "{\"auto_restart\": \"yes\"}",
    "[1, 2, 3]",  // JSON, but not a config
    "",  // an empty file
  ])
  func aFileThatDoesNotDecodeIsUnreadableNeverTheDefaults(text: String) throws {
    let dir = try scratch()
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let path = dir + "/desktop.json"
    try Data(text.utf8).write(to: URL(fileURLWithPath: path))
    #expect(ConfigFile.read(path) == .unreadable)
  }

  /// One unknown value costs that one item, not the file: an older or newer build's file still loads.
  @Test func anUnknownHostOrAnUnknownKeyStillLoads() throws {
    let dir = try scratch()
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let path = dir + "/desktop.json"
    try Data("{\"agent_dir\": \"/home/alex/agent\", \"host\": \"hologram\", \"from_a_newer_build\": {\"x\": 1}}".utf8).write(
      to: URL(fileURLWithPath: path))
    guard case .loaded(let c) = ConfigFile.read(path) else {
      Issue.record("an unknown value made the whole file unreadable")
      return
    }
    #expect(c.agentDir == "/home/alex/agent" && c.host == DesktopConfig.defaults.host)
  }

  @Test func aFolderOrAFileThatMayNotBeReadIsUnreadable() throws {
    let dir = try scratch()
    defer {
      chmod(dir + "/locked.json", 0o600)
      try? FileManager.default.removeItem(atPath: dir)
    }
    try FileManager.default.createDirectory(atPath: dir + "/desktop.json", withIntermediateDirectories: true)
    #expect(ConfigFile.read(dir + "/desktop.json") == .unreadable)
    try ConfigFile.save(.defaults, to: dir + "/locked.json")
    chmod(dir + "/locked.json", 0o000)
    #expect(ConfigFile.read(dir + "/locked.json") == (getuid() == 0 ? .loaded(.defaults) : .unreadable))
    try FileManager.default.createSymbolicLink(atPath: dir + "/dangling.json", withDestinationPath: dir + "/nowhere.json")
    #expect(ConfigFile.read(dir + "/dangling.json") == .unreadable)
  }

}
