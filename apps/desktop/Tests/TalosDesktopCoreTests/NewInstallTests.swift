import Foundation
import Testing

@testable import TalosDesktopCore
import TalosTestSupport

/// #301: "new" is decided from two paths only: no desktop.json and no supervisor.json.
@Suite("A new install is told by two files")
struct NewInstallTests {
  private func scratch() throws -> String {
    let dir = (TestTemp.base as NSString).appendingPathComponent("talos-cfgread-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    return dir
  }

  private func put(_ path: String) throws { try Data("{}".utf8).write(to: URL(fileURLWithPath: path)) }

  @Test func neitherFileMeansNew() throws {
    let d = try scratch()
    defer { try? FileManager.default.removeItem(atPath: d) }
    #expect(NewInstall.isNew(desktopJson: d + "/support/desktop.json", supervisorJson: d + "/home/supervisor.json"))
  }

  @Test func aDesktopFileMeansUpgrade() throws {
    let d = try scratch()
    defer { try? FileManager.default.removeItem(atPath: d) }
    try put(d + "/desktop.json")
    #expect(!NewInstall.isNew(desktopJson: d + "/desktop.json", supervisorJson: d + "/supervisor.json"))
  }

  @Test func onlyASupervisorFileMeansUpgrade() throws {
    let d = try scratch()
    defer { try? FileManager.default.removeItem(atPath: d) }
    try put(d + "/supervisor.json")
    #expect(!NewInstall.isNew(desktopJson: d + "/desktop.json", supervisorJson: d + "/supervisor.json"))
  }
}
