import Foundation
import Testing
@testable import TalosDesktopCore

enum RealScreens {
  static func rows(_ name: String, in fixtures: String = "real-2.1.318") throws -> [String] {
    let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("Fixtures/" + fixtures)
    let text = try String(contentsOf: dir.appendingPathComponent(name + ".txt"), encoding: .utf8)
    return TmuxCommands.parseCapture(text)
  }
}

@Suite("PointerTyper draft guard")
struct PointerTyperDraftTests {
  @Test func theRealDraftIsFoundAndBlocksTheLineWithNoClientAttached() throws {
    let rows = try RealScreens.rows("draft-input")
    #expect(rows.contains { $0.contains("\u{276F}\u{00A0}hello draft") }, "control: the capture has the NBSP draft row")
    let draft = PointerTyper.draftPresent(rows: rows)
    #expect(draft)
    #expect(!PointerTyper.mayType(screen: .none, lastClientActivity: nil, now: 100, draftPresent: draft, boxVisible: true))
    #expect(PointerTyper.mayType(screen: .none, lastClientActivity: nil, now: 100, draftPresent: false, boxVisible: true))
  }

  @Test func theRealEmptyBoxIsNotADraftDespiteAHistoryLine() throws {
    let rows = try RealScreens.rows("empty-input")
    #expect(rows.contains { $0.hasPrefix("\u{276F} Talos: new message") }, "control: a history line with an ASCII space is there")
    #expect(!PointerTyper.draftPresent(rows: rows))
  }
}

@Suite("PointerTyper needs the input box")
struct PointerTyperInputBoxTests {
  @Test(arguments: [
    "trust-dialog", "mcp-consent", "bypass-disclaimer", "bash-permission", "bash-permission-cursor2", "write-permission",
    "askuser-select", "perm-background-bash-ask", "perm-subagent-ask", "onboarding-theme",
  ])
  func aDialogOrPromptIsNotABox(name: String) throws {
    let rows = try RealScreens.rows(name).map { InputBoxAttributes.stripEscapes($0) }
    #expect(PointerTyper.inputBox(rows: rows) == nil, "\(name)")
  }
}

@Suite("Live dialog is the whole dialog")
struct LiveDialogTests {
  @Test func theRealNotLoggedInScreenFlagsAndAnIdleLoggedInScreenDoesNot() throws {
    let rows = try RealScreens.rows("login-not-logged-in")
    #expect(DialogMatcher.workerScreen(rows) == .loginExpired)
    // the supervisor tells the owner from liveDialog; it used to read this real screen as nothing
    #expect(DialogMatcher.liveDialog(rows) == .loginExpired)
    for idle in [try RealScreens.rows("empty-input"), try RealScreens.rows("draft-input")] {
      #expect(DialogMatcher.workerScreen(idle) == .none && DialogMatcher.liveDialog(idle) == .none)
    }
  }
}
