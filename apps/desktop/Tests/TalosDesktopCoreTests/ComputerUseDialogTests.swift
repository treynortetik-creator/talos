import Foundation
import Testing
@testable import TalosDesktopCore

/// The computer-use permission dialog as the real Claude Code 2.1.322 draws it (Fixtures/real-2.1.322/computer-use-permissions*.txt, README),
/// and the rule for its one key (`ComputerUseDismiss`). Screens are the captures; a variant built from one in a test says SYNTHETIC.
@Suite("The computer-use permission dialog")
struct ComputerUseDialogTests {
  func rows(_ name: String) throws -> [String] { try RealScreens.rows(name, in: "real-2.1.322") }
  /// SYNTHETIC: the capture with one row replaced.
  func edited(_ name: String, _ change: (inout [String]) -> Void) throws -> [String] {
    var r = try rows(name)
    change(&r)
    return r
  }
  /// The row that holds `text`; for an option, the row that is that option (the dialog's own text names "Try again" too).
  func index(_ r: [String], _ text: String) -> Int? {
    let t = text.trimmingCharacters(in: .whitespaces)
    if DialogMatcher.Strings.computerUseOptions.contains(t) {
      return r.firstIndex { DialogMatcher.clean($0) == t }
    }
    return r.firstIndex { $0.contains(text) }
  }

  @Test func anythingButTheWholeDialogIsNotIt() throws {
    let bad: [(String, [String])] = try [
      ("no footer", edited("computer-use-permissions") { r in if let i = index(r, "Enter to confirm") { r[i] = "" } }),
      ("another footer", edited("computer-use-permissions") { r in if let i = index(r, "Enter to confirm") { r[i] = "  Enter to select · Esc to cancel" } }),
      ("another title", edited("computer-use-permissions") { r in if let i = index(r, "Computer Use needs") { r[i] = "  Computer Use needs your OK" } }),
      ("an option renamed", edited("computer-use-permissions") { r in if let i = index(r, "Try again") { r[i] = "     Allow anyway" } }),
      ("numbered options", edited("computer-use-permissions") { r in if let i = index(r, "Try again") { r[i] = "     3. Try again" } }),
      ("two cursors", edited("computer-use-permissions") { r in if let i = index(r, "     Try again") { r[i] = "   ❯ Try again" } }),
      ("no cursor", edited("computer-use-permissions") { r in if let i = index(r, "❯ Open") { r[i] = "     Open System Settings → Accessibility" } }),
      ("a permission row missing", edited("computer-use-permissions") { r in if let i = index(r, "Screen Recording: ") { r[i] = "" } }),
      ("a row after the footer", edited("computer-use-permissions") { r in r[r.count - 1] = "  more output" }),
    ]
    for (why, screen) in bad {
      #expect(DialogMatcher.computerUseBlock(screen) == nil, "\(why)")
      #expect(DialogMatcher.liveDialog(screen) != .computerUsePermissions, "\(why)")
    }
    // the dialog's words quoted in a conversation, with Claude's idle box below them: conversation, not the dialog
    let quoted = try rows("computer-use-permissions").prefix(28) + rows("computer-use-permissions-after-esc").suffix(4)
    #expect(DialogMatcher.computerUseBlock(Array(quoted)) == nil)
  }

  @Test func escapeIsTheOnlyKeyByName() {
    let t = TmuxCommands(tmux: "/usr/bin/tmux", socket: "talos-test-x", configPath: "/dev/null", session: "t-trip")
    let argv = t.sendEscape()
    #expect(argv.suffix(4) == ["send-keys", "-t", t.paneTarget, "Escape"])
    #expect(!argv.contains("Enter") && !argv.contains("-l") && !argv.contains("-H"))
  }

  @Test func atMostThreeAnHourThenItIsLeftAndSaidOnce() {
    var d = ComputerUseDismiss()
    var t = 0.0
    for _ in 0..<ComputerUseDismiss.perHour {
      do { let v = d.look(onScreen: true, now: t); #expect(v == .press) }
      d.pressed(now: t)
      t += 60
      do { let v = d.look(onScreen: false, now: t); #expect(v == .fading) }
      do { let v = d.look(onScreen: false, now: t + ComputerUseDismiss.goneAfter); #expect(v == .gone) }
    }
    do { let v = d.look(onScreen: true, now: t); #expect(v == .limit(first: true)) }
    #expect(d.leftForOwner)
    do { let v = d.look(onScreen: true, now: t + 1); #expect(v == .limit(first: false)) }
    // an hour after the first press, one is free again
    do { let v = d.look(onScreen: false, now: 3600); #expect(v == .fading) }
    do { let v = d.look(onScreen: false, now: 3600 + ComputerUseDismiss.goneAfter); #expect(v == .gone) }
    do { let v = d.look(onScreen: true, now: 3600 + ComputerUseDismiss.goneAfter); #expect(v == .press) }
  }
}
