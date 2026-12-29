import Foundation
import Testing
@testable import TalosDesktopCore

/// Needs-you prompts: the key plan for an answer. Arrows and Enter only, never a digit; the moves come from the CURRENT cursor row of a
/// fresh read of the same dialog (the real Select starts on a different row in each dialog and wraps at its ends).
@Suite("DialogAnswer plans the keys")
struct DialogAnswerTests {
  typealias D = DialogReader.Dialog
  static func trust(_ cursor: Int?, subject: String? = "/private/tmp/p") -> D {
    D(kind: .trust, subject: subject, options: NeedsYouScreens.trustOptions, cursor: cursor)
  }
  static func mcp(_ cursor: Int?) -> D { D(kind: .mcpConsent, subject: "harmless", options: NeedsYouScreens.mcpOptions, cursor: cursor) }

  @Test func theMovesComeFromTheCurrentRowNotTheOfferedOne() {
    // offered with the cursor on the last row; the owner moved it to the first before the tap arrived
    #expect(DialogAnswer.plan(offered: Self.mcp(2), fresh: Self.mcp(0), choice: 2) == .keys([.down, .down, .enter]))
    #expect(DialogAnswer.plan(offered: Self.mcp(2), fresh: Self.mcp(1), choice: 0) == .keys([.up, .enter]))
  }

  @Test func aFreshReadThatIsNotTheSameDialogGetsNoKeys() {
    let offered = Self.trust(0)
    #expect(DialogAnswer.plan(offered: offered, fresh: nil, choice: 1) == .refuse(.unreadable))
    #expect(DialogAnswer.plan(offered: offered, fresh: Self.mcp(2), choice: 1) == .refuse(.kindChanged))
    var renamed = Self.trust(0)
    renamed.options[1] = "Yes, I trust this folder and everything in it"
    #expect(DialogAnswer.plan(offered: offered, fresh: renamed, choice: 1) == .refuse(.optionsChanged))
    var reordered = Self.trust(0)
    reordered.options = Array(NeedsYouScreens.trustOptions.reversed())
    #expect(DialogAnswer.plan(offered: offered, fresh: reordered, choice: 1) == .refuse(.optionsChanged))
    var fewer = Self.mcp(0)
    fewer.options.removeLast()
    #expect(DialogAnswer.plan(offered: Self.mcp(2), fresh: fewer, choice: 0) == .refuse(.optionsChanged))
  }

  @Test func aBadChoiceANoCursorAndLoginGetNoKeys() {
    #expect(DialogAnswer.plan(offered: Self.trust(0), fresh: Self.trust(0), choice: 2) == .refuse(.badChoice))
    #expect(DialogAnswer.plan(offered: Self.trust(0), fresh: Self.trust(0), choice: -1) == .refuse(.badChoice))
    #expect(DialogAnswer.plan(offered: Self.trust(0), fresh: Self.trust(nil), choice: 1) == .refuse(.noCursor))
    let login = D(kind: .login, subject: nil, options: [], cursor: nil)
    #expect(DialogAnswer.plan(offered: login, fresh: login, choice: 0) == .refuse(.noKeys))
  }

  @Test func anArrowMustMoveTheRowByExactlyOneInItsDirection() {
    #expect(DialogAnswer.moved(.down, from: 0, to: 1))
    #expect(DialogAnswer.moved(.up, from: 2, to: 1))
    #expect(!DialogAnswer.moved(.down, from: 0, to: 0), "did not move")
    #expect(!DialogAnswer.moved(.down, from: 1, to: 0), "the wrong way")
    #expect(!DialogAnswer.moved(.down, from: 0, to: 2), "two rows")
    #expect(!DialogAnswer.moved(.up, from: 0, to: 2), "a wrap is not a move")
    #expect(!DialogAnswer.moved(.down, from: 1, to: nil))
    #expect(!DialogAnswer.moved(.enter, from: 0, to: 1))
  }
}
