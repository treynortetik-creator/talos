import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@Suite("Review OC3 R2 core", .serialized)
struct ReviewOC3R2CoreTests {
  private func tempHome() throws -> String {
    let t = (TestTemp.base as NSString).appendingPathComponent("talos-r2-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: t, withIntermediateDirectories: true)
    let p = realpath(t, nil)!
    defer { free(p) }
    return String(cString: p)
  }

  private func mkdir(_ p: String) throws {
    try FileManager.default.createDirectory(atPath: p, withIntermediateDirectories: true)
  }

  @Test func FINDING_aSymlinkedDotClaudeIsStillRefused() throws {
    let home = try tempHome()
    defer { try? FileManager.default.removeItem(atPath: home) }
    try mkdir(home + "/dotfiles/claude/projects")
    try FileManager.default.createSymbolicLink(atPath: home + "/.claude", withDestinationPath: home + "/dotfiles/claude")
    try FileManager.default.createSymbolicLink(atPath: home + "/innocent", withDestinationPath: home + "/.claude/projects")
    for p in ["/dotfiles/claude", "/dotfiles/claude/projects", "/.claude", "/.claude/projects", "/innocent"] {
      #expect(WorkerSpec.folderProblem(home + p, home: home, talosHome: home + "/t") != nil, "\(p) passed")
    }
  }

  @Test func FINDING_aFolderTheProtocolCantCarryIsRefused() throws {
    let home = try tempHome()
    defer { try? FileManager.default.removeItem(atPath: home) }
    try mkdir(home + "/we\u{7f}ird")
    try FileManager.default.createSymbolicLink(atPath: home + "/clean", withDestinationPath: home + "/we\u{7f}ird")
    #expect(WorkerSpec.folderProblem(home + "/clean", home: home, talosHome: home + "/t") != nil, "control character")
    var deep = home
    for _ in 0..<10 { deep += "/" + String(repeating: "d", count: 60) }
    try mkdir(deep)
    #expect(WorkerSpec.folderProblem(deep, home: home, talosHome: home + "/t") != nil, "\(deep.utf8.count) bytes")
  }

  @Test func FINDING_aQuotedResumeErrorIsNotAMissingSession() {
    #expect(!DialogMatcher.resumeMissing(["  the supervisor treats No session found with ID as a failure"]))
  }
}
