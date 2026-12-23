import Foundation
import Testing
@testable import TalosDesktopCore

/// Claude Code's usage-limit screen (`UsageLimitScreen`): known by every reader as its own kind, read loosely on the words and strictly on
/// the shape, never a key from any sender, and the owner's lines. The screens are SYNTHETIC (Fixtures/synthetic/usage-limit*.txt, README):
/// no real capture exists yet; they are built from the CLI's own strings.
@Suite("The usage-limit screen")
struct UsageLimitScreenTests {
  func rows(_ name: String) throws -> [String] { try RealScreens.rows(name, in: "synthetic") }

  static let neverSaid = ["answer", "approve", "accept", "confirm", "terminals"]

  /// Every known form (the 2.1.323 binary's strings): other paying or waiting options, other headlines, rows under the menu, a narrow pane.
  static let all = [
    "usage-limit", "usage-limit-cursor3", "usage-limit-session", "usage-limit-weekly-model", "usage-limit-add-funds", "usage-limit-admin",
    "usage-limit-footer-status", "usage-limit-hint-row", "usage-limit-narrow", "usage-limit-switch-to-usage", "usage-limit-upgrade-only",
  ]

  @Test(arguments: all)
  func theScreenIsItsOwnKindForEveryReader(name: String) throws {
    let screen = try rows(name)
    let info = try #require(UsageLimitScreen.read(screen), "\(name)")
    #expect(DialogMatcher.classify(screen) == .usageLimit(info))
    #expect(DialogMatcher.liveDialog(screen) == .usageLimit(info))
    #expect(DialogMatcher.workerScreen(screen) == .usageLimit(info))
    #expect(DialogMatcher.takesNoKeys(screen))
    #expect(DialogMatcher.Screen.usageLimit(info).isDialog && DialogMatcher.Screen.usageLimit(info).answerless)
    #expect(DialogMatcher.Screen.usageLimit(info).takesNoKeys)
    #expect(DialogMatcher.Screen.usageLimit(info).label == "usage limit")
    #expect(WorkerNotice.promptName(.usageLimit(info)) == "usage limit")
    // no other reader takes it for a prompt it may announce with "answer", or a dialog a tap may press
    #expect(PromptDetector.detect(screen) == nil)
    #expect(DialogReader.read(rows: screen) == nil)
  }

  /// Whether the menu is live is read from the menu and Claude's own input-box frame below it, never from the rows under that box: those
  /// decide whether a KEY goes (`KeyGuard`), not whether the menu is the screen. A quoted menu over a box with an owner's own status line
  /// under it (Main runs the owner's line) or the old recorder's bare model is still quoted, on a thread and on Main alike (both read
  /// `UsageLimitScreen.read`). And a status line that draws a frame of its own under a LIVE menu proves nothing: Claude Code draws every
  /// status row from the third column, its own box from the first.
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

  @Test func anythingButTheWholeScreenIsNotIt() throws {
    // the same words in a conversation, which ends in Claude's input box
    let quoted = try rows("usage-limit-quoted")
    #expect(UsageLimitScreen.read(quoted) == nil)
    #expect(DialogMatcher.liveDialog(quoted) != .usageLimit(.init(model: "Fable", resets: "4pm")))
    #expect(!DialogMatcher.takesNoKeys(try rows("usage-limit-after-esc")))
    let real = try rows("usage-limit")
    let swap = { (a: String, b: String) in real.map { $0.replacingOccurrences(of: a, with: b) } }
    // no option of a known waiting or paying form: not this menu (still a select: no key, `KeyGuard`)
    let none = real.map {
      $0.replacingOccurrences(of: "Stop and wait for limit to reset", with: "Keep going")
        .replacingOccurrences(of: "Wait here, then continue automatically when the limit resets", with: "Something else")
        .replacingOccurrences(of: "Switch to usage credits", with: "Switch models")
    }
    #expect(UsageLimitScreen.read(none) == nil)
    #expect(KeyGuardTests.allowed(none).isEmpty)
    // two cursors
    #expect(UsageLimitScreen.read(swap("    2. Wait", "  ❯ 2. Wait")) == nil)
    // no title and no headline: nothing says it is this menu (the select still gets no key)
    let bare = swap("What do you want to do?", "Pick one").map { $0.replacingOccurrences(of: "You've hit your Fable limit", with: "Something") }
    #expect(UsageLimitScreen.read(bare) == nil)
    #expect(KeyGuardTests.allowed(bare).isEmpty)
    // options not numbered from 1
    #expect(UsageLimitScreen.read(swap("1. Stop", "4. Stop")) == nil)
    // the headline is not needed: the title and the options are the menu; rows under the options do not matter
    #expect(UsageLimitScreen.read(swap("You've hit your Fable limit", "Something else")) == .init(model: nil, resets: "4pm (Europe/Paris)"))
    #expect(UsageLimitScreen.read(real + ["  some more output"]) != nil)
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

  // MARK: the watch: once per appearance, a settled miss, at most one line an hour

}
