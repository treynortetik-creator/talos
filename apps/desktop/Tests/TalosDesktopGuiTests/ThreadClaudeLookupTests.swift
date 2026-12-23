import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport
@testable import TalosDesktop

/// A thread session runs the claude setup checked: the launch source names what `MainClaude` finds (~/.local/bin first, then the login
/// environment's PATH), the same program Main starts. Plain tests, no window.
@Suite("Thread sessions find claude the way Main does")
struct ThreadClaudeLookupTests {
  /// A home with `.local/bin/claude` (the new one) and a folder on the PATH with an old one, as scripts in a talos-bin- folder.
  struct Tree {
    let root: String
    var home: String { root + "/home" }
    var oldDir: String { root + "/old-bin" }
    var local: String { home + "/.local/bin/claude" }
    var old: String { oldDir + "/claude" }
    func env() -> [String: String] { ["HOME": home, "PATH": oldDir + ":/usr/bin:/bin"] }
  }
  func tree(local: Bool = true, old: Bool = true) throws -> Tree {
    let t = Tree(root: TestTemp.base + "talos-bin-" + UUID().uuidString)
    func script(_ path: String, _ version: String) throws {
      try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
      FileManager.default.createFile(atPath: path, contents: Data("#!/bin/sh\necho '\(version) (Claude Code)'\n".utf8), attributes: [.posixPermissions: 0o755])
    }
    try FileManager.default.createDirectory(atPath: t.home, withIntermediateDirectories: true)
    if local { try script(t.local, "2.1.328") }
    if old { try script(t.old, "2.1.246") }
    return t
  }
  func cfg(_ claudePath: String) -> DesktopConfig {
    var c = DesktopConfig.defaults
    c.claudePath = claudePath
    return c
  }

  @Test func aNamedProgramIsTheOneUsedNeverLocalBin() throws {
    let t = try tree()
    defer { try? FileManager.default.removeItem(atPath: t.root) }
    #expect(SupervisorController.launchSource(cfg(t.old), loginEnv: t.env()).claudePath == t.old)
    // a path written with ~ is the owner's home, as it is for Main
    #expect(SupervisorController.launchSource(cfg("~/.local/bin/claude"), loginEnv: t.env()).claudePath != "~/.local/bin/claude")
  }

}
