import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("The usage-limit screen")
struct UsageLimitScreenTests {
  func rows(_ name: String) throws -> [String] { try RealScreens.rows(name, in: "synthetic") }

  @Test func aQuotedMenuIsQuotedWhateverIsUnderTheBoxAndAStatusLineFrameProvesNothing() throws {
    for name in ["usage-limit-quoted-user-status", "usage-limit-quoted-old-model-row"] {
      let r = try rows(name)
      #expect(UsageLimitScreen.read(r) == nil, "\(name)")
      #expect(!DialogMatcher.takesNoKeys(r), "\(name)")
      if case .usageLimit = DialogMatcher.liveDialog(r) { Issue.record("\(name): read as the live menu") }
      // and no key goes all the same: the row under the box is not one Talos allows
      #expect(KeyGuard.refusal(r, intent: .box(.empty))?.why == "row_under_box", "\(name)")
    }
    // a column-0 rule in the conversation between the quoted menu and the box is not the box: the scan goes on to the real one
    let q = try rows("usage-limit-quoted")
    let cooked = try #require(q.firstIndex { $0.hasPrefix("✻ Cooked") })
    let ruleBetween = Array(q[...cooked]) + [String(repeating: "─", count: 60), "a note under a rule", ""] + Array(q[(cooked + 1)...])
    #expect(UsageLimitScreen.read(ruleBetween) == nil, "quoted: Claude's box is further down")
    let fake = try rows("usage-limit-fake-frame-status")
    #expect(UsageLimitScreen.read(fake) == .init(model: "Fable", resets: "4pm (Europe/Paris)"))
    for (n, i) in KeyGuardTests.intents { #expect(KeyGuard.refusal(fake, intent: i)?.why == "usage_limit", "\(n)") }
    // the same fake frame drawn from the first column would be Claude's own frame: that is what the rule reads (a control)
    let firstColumn = fake.map { $0.hasPrefix("  ─") || $0 == "  ❯ " ? String($0.dropFirst(2)) : $0 }
    #expect(UsageLimitScreen.read(firstColumn) == nil, "control: a first-column frame below the menu proves it quoted")
  }

  @Test func noKeySenderMayPressIntoIt() throws {
    let screen = try rows("usage-limit-cursor3")
    let info = try #require(UsageLimitScreen.read(screen))
    // the pointer typer: not "no dialog", whatever else holds
    #expect(!PointerTyper.mayType(screen: .usageLimit(info), lastClientActivity: nil, now: 100, draftPresent: false, boxVisible: true))
    // the dev-warning auto-accept decides on what classify says: never the warning
    if case .devChannels = DialogMatcher.classify(screen) { Issue.record("read as the dev-channel warning") }
    // the tap answerer reads nothing off it, so it has nothing to press
    #expect(DialogReader.read(rows: screen) == nil)
    // the computer-use Escape is only for that dialog's exact shape
    #expect(DialogMatcher.computerUseBlock(screen) == nil)
  }
}
