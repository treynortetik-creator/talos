import Foundation
import Testing

@testable import TalosDesktopCore

/// The real dialog of Main's first start with the seal (Tests/Fixtures/real-dev-channels): the matcher reads it, and the keys to "Exit" are
/// the ones the popup and the card send (Down, then Enter).
@Suite("The real development-channels capture")
struct DevChannelsCaptureTests {
  static let rows: [String] = {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent(
      "Fixtures/real-dev-channels/dev-channels-capture.txt")
    return ((try? String(contentsOf: url, encoding: .utf8)) ?? "").components(separatedBy: "\n")
  }()

  /// Down moves the highlight to "Exit" (row 2): the screen after the Down is read as Exit highlighted, and from there Enter is the Exit.
  @Test func downFromTheFirstRowLandsOnExit() {
    let afterDown = Self.rows.map { $0.replacingOccurrences(of: "❯ 1.", with: "  1.").replacingOccurrences(of: "  2. Exit", with: "❯ 2. Exit") }
    guard case .devChannels(let d) = DialogMatcher.classify(afterDown) else {
      Issue.record("the screen after Down is not the dialog")
      return
    }
    #expect(d.highlighted == DialogMatcher.Strings.devExit)
  }

  /// The tester's own VM, Claude Code 2.1.346 (Tests/Fixtures/real-2.1.346-main): Main's dev-channels warning, plain and as `capture-pane -e` drew it
  /// (each word of the footer its own colour run). Both are the live warning and the key may go to it.
  @Test func theRealMainWarningFromTheTestersVMIsLivePlainAndWithItsColourRuns() throws {
    let plain = try RealScreens.rows("main-devchannel-pane", in: "real-2.1.346-main")
    let escapedRows = try RealScreens.rows("main-devchannel-pane.ansi", in: "real-2.1.346-main")
    #expect(escapedRows.contains { $0.contains("\u{1B}[") }, "control: the capture carries colour codes")
    let stripped = escapedRows.map(InputBoxAttributes.stripEscapes)
    #expect(stripped.contains { $0.contains("enter to confirm \u{00B7} esc to cancel") }, "control: the footer is lower case with U+00B7")
    let intent = KeyGuard.Intent.devWarning(highlighted: DialogMatcher.Strings.devConfirm, channels: ["server:talos-app"])
    for rows in [plain, stripped] {
      #expect(DialogMatcher.liveDevChannels(rows), "\(rows)")
      #expect(KeyGuard.refusal(rows, intent: intent) == nil, "\(String(describing: KeyGuard.refusal(rows, intent: intent)?.why))")
    }
  }
}
