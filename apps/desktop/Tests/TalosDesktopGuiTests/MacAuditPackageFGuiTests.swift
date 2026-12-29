import AppKit
import Foundation
import Testing
import TalosDesktopCore
@testable import TalosDesktop
import TalosTestSupport

extension GuiSerial {
@MainActor
@Suite("Mac audit F: unreachable window", .serialized, .scratchWorld, .enabled(if: guiTestsEnabled))
struct MacAuditPackageFGuiTests {
  final class Spy: @unchecked Sendable {
    var opened: [URL] = []
    var problems: [String] = []
    var saved: [URL] = []
  }

  func controller(_ relay: FakeRelay, saveTo dest: URL?, _ spy: Spy) -> WebController {
    cannotTakeTheKeyboard()
    let c = WebController()
    c.openExternal = { spy.opened.append($0) }
    c.downloadProblem = { spy.problems.append($0) }
    c.downloadSaved = { spy.saved.append($0) }
    c.chooseDestination = { _, done in done(dest) }
    c.configure(relay: relay.relay)
    c.prepare()
    return c
  }

  @Test func savingOverAFileKeepsTheOldOneWhenTheDownloadBreaks() async throws {
    let relay = try FakeRelay { r in
      r.path == "/media/m_01CUT"
        ? .init(headers: ["Content-Type": "application/zip", "Content-Disposition": "attachment; filename=\"pack.zip\""], body: "PART", declaredLength: 4000)
        : .init(body: "<html>app</html>")
    }
    defer { relay.stop() }
    let spy = Spy()
    let dir = URL(fileURLWithPath: TestTemp.base + "/talos-dl-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let dest = dir.appendingPathComponent("pack.zip")
    try "OLD".write(to: dest, atomically: true, encoding: .utf8)
    let c = controller(relay, saveTo: dest, spy)
    #expect(await pumpUntil(3) { relay.saw("/") })
    c.routeExternal(URL(string: relay.origin + "/media/m_01CUT")!)
    #expect(await pumpUntil(8) { !spy.problems.isEmpty }, "a cut-off download passed in silence")
    #expect((try? String(contentsOf: dest, encoding: .utf8)) == "OLD", "the old file was deleted before the new one arrived")
    #expect((try FileManager.default.contentsOfDirectory(atPath: dir.path)) == ["pack.zip"], "a half-written file was left behind")
  }

  @Test func anAttachmentIsSavedInsideTheAppAndReplacesTheOldFileOnlyWhenComplete() async throws {
    let relay = try FakeRelay { r in
      r.path == "/media/m_01OK"
        ? .init(headers: ["Content-Type": "application/zip", "Content-Disposition": "attachment; filename=\"pack.zip\""], body: "NEWBYTES")
        : .init(body: "<html>app</html>")
    }
    defer { relay.stop() }
    let spy = Spy()
    let dir = URL(fileURLWithPath: TestTemp.base + "/talos-dl-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let dest = dir.appendingPathComponent("pack.zip")
    try "OLD".write(to: dest, atomically: true, encoding: .utf8)
    let c = controller(relay, saveTo: dest, spy)
    #expect(await pumpUntil(3) { relay.saw("/") })
    c.routeExternal(URL(string: relay.origin + "/media/m_01OK")!)
    #expect(await pumpUntil(8) { !spy.saved.isEmpty }, "never saved; problems \(spy.problems)")
    #expect((try? String(contentsOf: dest, encoding: .utf8)) == "NEWBYTES")
    #expect((try FileManager.default.contentsOfDirectory(atPath: dir.path)) == ["pack.zip"])
    #expect(spy.opened.isEmpty, "the browser got a link that answers 401: \(spy.opened)")
  }
}
}
