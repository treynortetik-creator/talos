import Foundation
import Testing
import TalosDesktopCore

@testable import TalosSupervisor

/// Issue 1431 (a): on a Mac with no tmux, Main's pane stayed blank behind the real CLI's development-channels warning. The bytes are what
/// Claude Code 2.1.347 really wrote (Tests/Fixtures/real-2.1.347-direct), fed through the direct host's own screen.
@Suite("Direct host: the real development-channels warning")
struct DevChannelsDirectHostTests {
  static func bytes(_ name: String) throws -> [UInt8] {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent(
      "Fixtures/real-2.1.347-direct/\(name).raw")
    return Array(try Data(contentsOf: url))
  }

  @Test(arguments: ["resume", "fresh"])
  func theWarningIsOnTheScreenAndTheGuardAnswersIt(_ name: String) throws {
    let h = SwiftTermPtyHost(cols: 120, rows: 40)
    h.showForTests(try Self.bytes(name))
    let rows = try #require(h.visibleRows())
    #expect(rows.contains { $0.contains(DialogMatcher.Strings.devTitle) }, "\(rows)")
    #expect(DialogMatcher.liveDevChannels(rows), "\(rows)")
    let screen = DialogMatcher.classify(rows)
    guard case .devChannels(let d) = screen else {
      Issue.record("not the dev-channels dialog: \(rows)")
      return
    }
    #expect(d.channels == [AutoConfirmGuard.talosChannel] && d.highlighted == DialogMatcher.Strings.devConfirm, "\(d)")
    #expect(DialogReader.read(rows: rows)?.kind == .devChannels, "\(rows)")
    let intent = KeyGuard.Intent.devWarning(highlighted: DialogMatcher.Strings.devConfirm, channels: [AutoConfirmGuard.talosChannel])
    #expect(KeyGuard.refusal(rows, intent: intent) == nil, "\(String(describing: KeyGuard.refusal(rows, intent: intent)?.why))")
  }
}

@Suite("Direct host: Main answers the real development-channels bytes", .serialized)
struct DevChannelsDirectHostMainTests {
  @Test(arguments: ["resume", "fresh"])
  func theRealBytesAreAnsweredWithOneEnter(_ name: String) throws {
    let r = try Rig(.direct, scenario: "dev-dialog-real-bytes.sh", env: ["FAKE_RAW": name])
    defer { r.teardown() }
    r.start()
    #expect(r.wait(10) { r.screenContains(DialogMatcher.Strings.devTitle) || r.audit.contains("auto_confirm ") }, "dialog shown: \(r.audit)")
    #expect(
      r.wait(20) { r.sup.tickNow(); return r.audit.contains(" auto_confirm ") }, "answered: phase \(r.phase()), needsYou \(String(describing: r.sup.status.needsYou)), audit: \(r.audit)")
  }
}
