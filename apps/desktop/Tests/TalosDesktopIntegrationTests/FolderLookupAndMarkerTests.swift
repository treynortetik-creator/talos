import Foundation
import Testing
@testable import TalosDesktopCore
@testable import TalosSupervisor

@Suite("Reading the machine for another agent")
struct MachineReadTests {

  @Test func aPidFileThatChangedWhileItWasBeingClearedIsPutBack() throws {
    let dir = NSTemporaryDirectory() + "talos-pidfile-" + UUID().uuidString
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let path = dir + "/bot.pid"
    let probe = LiveSystem()
    try Data("111\n".utf8).write(to: URL(fileURLWithPath: path))
    #expect(probe.removeFileIfUnchanged(path, expected: Data("111\n".utf8)))
    #expect(!FileManager.default.fileExists(atPath: path))
    try Data("222\n".utf8).write(to: URL(fileURLWithPath: path))
    #expect(!probe.removeFileIfUnchanged(path, expected: Data("111\n".utf8)), "it holds something else now")
    #expect(try String(contentsOfFile: path, encoding: .utf8) == "222\n", "put back untouched")
    #expect((try FileManager.default.contentsOfDirectory(atPath: dir)) == ["bot.pid"], "no leftover aside file")
  }
}
@Suite("A busy terminal server")
struct PaneListingTests {
  @Test func aRefusalOnTalosOwnSocketIsUnknownWhileItsServerRunsAndNothingOnceItIsGone() {
    let own = "/private/tmp/tmux-501/talos"
    #expect(LiveSystem.paneListing(socket: own, status: 1, timedOut: false, stdout: "", talosServerRuns: { true }) == .unknown)
    #expect(LiveSystem.paneListing(socket: own, status: 1, timedOut: false, stdout: "", talosServerRuns: { false }) == .noServer)
    #expect(LiveSystem.paneListing(socket: own, status: 15, timedOut: true, stdout: "", talosServerRuns: { false }) == .unknown)
    #expect(LiveSystem.paneListing(socket: "/private/tmp/tmux-501/default", status: 1, timedOut: false, stdout: "", talosServerRuns: { true }) == .noServer, "another socket's refusal is a dead socket file")
    guard case .panes(let p) = LiveSystem.paneListing(socket: own, status: 0, timedOut: false, stdout: "50\ts\t/x\n", talosServerRuns: { true }) else {
      Issue.record("not panes")
      return
    }
    #expect(p.map(\.panePid) == [50])
  }
}
