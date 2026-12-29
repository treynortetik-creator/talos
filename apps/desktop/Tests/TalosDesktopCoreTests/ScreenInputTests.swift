import CoreGraphics
import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Screen input: only into an allowed app in front, never into Talos")
struct ScreenInputTests {
  let allowed: Set<String> = ["com.example.notes"]
  let p = CGPoint(x: 50, y: 50)

  func apps(front: ScreenApp?, under: ScreenApp? = Fx.notes) -> FakeApps {
    let a = FakeApps(front: front)
    a.under = { _ in under }
    return a
  }

  @Test func withoutAccessibilityNothingIsPosted() {
    // CGEvent drops events silently without the grant, so a post would read as done when nothing happened
    let input = FakeInput()
    let core = Fx.core(input: input, apps: apps(front: Fx.notes), permissions: FakePermissions(ax: false))
    for r: ScreenInputRequest in [.click(p), .type("x"), .key("a"), .scroll(at: p, dx: 1, dy: 0)] {
      #expect(throws: ScreenRefusal.accessibilityNotGranted) { try core.perform(r, allowedBundleIDs: allowed) }
    }
    #expect(input.posted.isEmpty)
  }

  @Test func aClickLandingOnAnUngrantedWindowIsRefusedEvenWithAnAllowedAppInFront() {
    let input = FakeInput()
    let core = Fx.core(input: input, apps: apps(front: Fx.notes, under: Fx.secret))
    #expect(throws: ScreenRefusal.appNotAllowed(app: "com.example.secret", subject: .running(pid: 502))) { try core.perform(.click(p), allowedBundleIDs: allowed) }
    #expect(throws: ScreenRefusal.appNotAllowed(app: "com.example.secret", subject: .running(pid: 502))) {
      try core.perform(.scroll(at: p, dx: 0, dy: 1), allowedBundleIDs: allowed)
    }
    // Typing goes to the focused app, not to the pointer, so it is not blocked by what is under the pointer
    #expect(throws: Never.self) { try core.perform(.type("ok"), allowedBundleIDs: allowed) }
    let nothing = Fx.core(input: input, apps: apps(front: Fx.notes, under: nil))
    #expect(throws: ScreenRefusal.nothingAtPoint) { try nothing.perform(.click(p), allowedBundleIDs: allowed) }
    #expect(input.posted == [.text("ok")])
  }

  @Test func switchingAppsWhileTypingStopsTheRest() {
    let input = FakeInput()
    let a = apps(front: Fx.notes)
    input.after = { n in if n == 2 { a.front = Fx.secret } }
    let core = Fx.core(input: input, apps: a)
    let text = String(repeating: "abcdefgh", count: 10)  // 80 characters, five pieces
    #expect(throws: ScreenRefusal.frontChanged(app: "Notes Example")) { try core.perform(.type(text), allowedBundleIDs: allowed) }
    #expect(input.posted.count == 2)
    #expect(input.posted.allSatisfy { if case .text(let s) = $0 { s.utf16.count <= 16 } else { false } })
  }

  @Test func textIsCutIntoWholeCharacters() {
    let family = "👨‍👩‍👧‍👦"  // 11 UTF-16 units, one character
    let pieces = ScreenCore.chunks("ab" + family + "é" + family + String(repeating: "x", count: 20))
    #expect(pieces.joined() == "ab" + family + "é" + family + String(repeating: "x", count: 20))
    #expect(pieces.allSatisfy { $0.utf16.count <= ScreenCore.textChunkUnits })
    #expect(pieces.first == "ab" + family + "é")
    // A single character past the limit is a piece of its own rather than split
    let huge = "a" + String(repeating: "\u{0301}", count: 30)
    #expect(ScreenCore.chunks(huge) == [huge])
  }

  @Test func badRequestsAreRefusedBeforeAnyEvent() {
    let input = FakeInput()
    let core = Fx.core(input: input, apps: apps(front: Fx.notes))
    let bad: [ScreenInputRequest] = [
      .click(p, count: 0), .click(p, count: 4), .click(CGPoint(x: CGFloat.nan, y: 0)), .click(CGPoint(x: 1e9, y: 0)), .type(""),
      .type(String(repeating: "x", count: ScreenCore.maxTypedCharacters + 1)), .key(""), .key("cmd"), .key("cmd+a+b"),
      .key("cmd+banana"), .key("cmd++a"), .scroll(at: p, dx: 0, dy: 0), .scroll(at: p, dx: 0, dy: 20_000),
    ]
    for r in bad {
      #expect(throws: ScreenRefusal.self, "\(r)") { try core.perform(r, allowedBundleIDs: allowed) }
    }
    #expect(input.posted.isEmpty)
  }
}
