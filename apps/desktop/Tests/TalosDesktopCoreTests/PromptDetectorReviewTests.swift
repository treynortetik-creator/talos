import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("PromptDetector review")
struct PromptDetectorReviewTests {
  @Test func typingIntoTypeSomethingIsNotANewPrompt() throws {
    let real = try #require(PromptDetector.detect(try RealScreens.rows("askuser-select")))
    let typing = try RealScreens.rows("askuser-select").map { row -> String in
      if row.hasPrefix("\u{276F} 1. Red") { return "  1. Red" }
      if row.hasPrefix("  3. Type something.") { return "\u{276F} 3. my own colour is teal" }
      return row
    }
    let p = try #require(PromptDetector.detect(typing))
    #expect(p.hash == real.hash)
    #expect(p.region != real.region)
  }
}

@Suite("PromptWatch review")
struct PromptWatchReviewTests {
  func prompt(_ name: String) throws -> PromptDetector.Prompt { try #require(PromptDetector.detect(try RealScreens.rows(name))) }

  @Test func aClientTypingLatelyHoldsTheNoticeAndAQuietOneDoesNot() throws {
    var w = PromptWatch()
    let p = try prompt("bash-permission")
    #expect(w.observe(p, at: 100, hold: true) == .none)
    #expect(w.observe(p, at: 110, hold: true) == .none, "10 s still, but the owner is typing")
    #expect(w.observe(p, at: 112, hold: false) == .none, "quiet only just now: the wait starts from the last activity")
    #expect(w.observe(p, at: 114.9, hold: false) == .none)
    #expect(w.observe(p, at: 115, hold: false) == .appeared(p))
  }
}

@Suite("PromptDetector on the permission captures")
struct PermissionFixtureTests {
  @Test(arguments: [
    "9223372036854775807:00", "153722867280912931:00", "99999999999999999999999999:59", "9223372036854775807 seconds", "9223372036854775807s",
    "99999999999999999999999999 seconds",
  ])
  func aCountdownOfAnySizeIsReadWithoutEndingTheApp(n: String) throws {
    let row = " \u{26A0} Claude Code will automatically block this request in \(n), to avoid it type something"
    let masked = PromptDetector.maskCountdown(["echo", row])
    let s = try #require(masked.seconds, "\(n)")
    #expect(s >= 0 && s <= PromptDetector.countdownCap, "\(n): \(s)")
  }
}
