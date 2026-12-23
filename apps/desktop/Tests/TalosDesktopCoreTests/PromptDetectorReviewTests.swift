import Foundation
import Testing
@testable import TalosDesktopCore

/// Review of the first prompt detector: a resize must not make a prompt a new one (S1), the dev-channels dialog is never generic
/// (S2), an owner-opened picker waits (S3), and the smaller cases (L1 to L6). Captures are REAL (Fixtures/real-2.1.318); anything
/// built here says SYNTHETIC.
@Suite("PromptDetector review")
struct PromptDetectorReviewTests {
  /// SYNTHETIC re-flow of a 120-column capture to `width` columns: a rule or a `╌` box row is redrawn at the new width; any other row
  /// that is too long is word-wrapped, its continuation rows indented as the row was. (Claude Code re-wraps by its own rules; this only
  /// has to change the layout the way a narrower pane does.)
  static func reflow(_ rows: [String], width: Int) -> [String] {
    var out: [String] = []
    for row in rows {
      if DialogMatcher.isFrameRule(row) {
        out.append(String(repeating: row.first(where: { $0 != " " }) ?? "\u{2500}", count: width))
      } else if row.trimmingCharacters(in: .whitespaces).allSatisfy({ $0 == "\u{254C}" }), !row.trimmingCharacters(in: .whitespaces).isEmpty {
        out.append(String(repeating: "\u{254C}", count: width))
      } else if row.count <= width {
        out.append(row)
      } else {
        let indent = String(row.prefix(while: { $0 == " " }))
        var line = ""
        for word in row.split(separator: " ", omittingEmptySubsequences: true) {
          let first = line.isEmpty
          let candidate = first ? indent + word : line + " " + word
          if candidate.count > width, !first {
            out.append(line)
            line = indent + word
          } else {
            line = candidate
          }
        }
        out.append(line)
      }
    }
    return out
  }

  // MARK: S1

  // MARK: L2

  /// SYNTHETIC: the cursor row of 10 moved to `4. Chat about this`, alone under the second rule.
  func cursorOnChat() throws -> [String] {
    try RealScreens.rows("askuser-select").map { row in
      if row.hasPrefix("\u{276F} 1. Red") { return "  1. Red" }
      if row.hasPrefix("  4. Chat about this") { return "\u{276F} 4. Chat about this" }
      return row
    }
  }

  /// SYNTHETIC: typing into `3. Type something.` with the cursor on it (the typed words replace the label) is not a new prompt.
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

  // MARK: S2

  @Test(arguments: [false, true])
  func theDevChannelsDialogIsNeverGeneric(boxed: Bool) {
    #expect(PromptDetector.detect(devDialog(boxed: boxed)) == nil)
    #expect(PromptDetector.detect(devDialog(highlight: 2, boxed: boxed)) == nil)
    // the title and the text scrolled off a short pane: the options and the footer are all that is left
    let short = devDialog(boxed: boxed).filter { !$0.contains("WARNING") && !$0.contains("--dangerously") && !$0.contains("Please use") }
    #expect(!short.contains { $0.contains("WARNING") })
    #expect(PromptDetector.detect(short) == nil)
    #expect(PromptDetector.detect(Array(short.suffix(5))) == nil)
  }

  // MARK: S3 and the question line

  @Test func transcriptChromeIsNeverTheQuestion() throws {
    let rule = String(repeating: "\u{2500}", count: 60)
    for chrome in ["\u{273B} Worked for 2s", "\u{23FA} Ran 1 command", "\u{23BF}  Interrupted"] {
      let p = try #require(PromptDetector.detect([rule, " " + chrome, " \u{276F} 1. A", "   2. B"]), "\(chrome)")
      #expect(p.question == nil, "\(chrome)")
      #expect(SupervisorNotice.workerPromptLine(prompt: p) == "This thread's session is waiting on a prompt; Talos could not put it on a card, so nothing was pressed and it still waits for your answer.")
    }
  }

  // MARK: L5

  // MARK: the question line has a real value

}

@Suite("PromptWatch review")
struct PromptWatchReviewTests {
  func prompt(_ name: String) throws -> PromptDetector.Prompt { try #require(PromptDetector.detect(try RealScreens.rows(name))) }

  /// S3: while an attached client has typed lately the prompt waits (the wait starts over with each look); once it is quiet the usual
  /// stillness applies.
  @Test func aClientTypingLatelyHoldsTheNoticeAndAQuietOneDoesNot() throws {
    var w = PromptWatch()
    let p = try prompt("bash-permission")
    #expect(w.observe(p, at: 100, hold: true) == .none)
    #expect(w.observe(p, at: 110, hold: true) == .none, "10 s still, but the owner is typing")
    #expect(w.observe(p, at: 112, hold: false) == .none, "quiet only just now: the wait starts from the last activity")
    #expect(w.observe(p, at: 114.9, hold: false) == .none)
    #expect(w.observe(p, at: 115, hold: false) == .appeared(p))
  }

  @Test func holdingNeverEndsAnAnnouncedPrompt() throws {
    var w = PromptWatch()
    let p = try prompt("bash-permission")
    _ = w.observe(p, at: 100)
    #expect(w.observe(p, at: 105) == .appeared(p))
    #expect(w.observe(p, at: 106, hold: true) == .none)
    #expect(w.current != nil)
  }

  /// L3: the idle box (its status bar) is the prompt gone, at once; the same prompt back within 2 s is a new one.
  @Test func theIdleBoxClearsAtOnceAndTheSamePromptBackIsNew() throws {
    var w = PromptWatch()
    let p = try prompt("bash-permission")
    _ = w.observe(p, at: 100)
    #expect(w.observe(p, at: 105) == .appeared(p))
    #expect(w.observe(nil, at: 105.5, idle: true) == .cleared)
    #expect(w.observe(p, at: 106) == .none)
    #expect(w.observe(p, at: 111) == .appeared(p))
  }

}


/// Real bypass-mode permission prompts (`perm-*`, README). Claude Code's own "Dangerous rm operation on critical path" prompt shows even
/// in bypass mode, never reaches the channel relay, and has a live countdown row that lives about two minutes.
@Suite("PromptDetector on the permission captures")
struct PermissionFixtureTests {
  let ts = ["perm-dangerous-rm-t0", "perm-dangerous-rm-t1", "perm-dangerous-rm-t2", "perm-dangerous-rm-t3"]
  func prompt(_ name: String) throws -> PromptDetector.Prompt { try #require(PromptDetector.detect(try RealScreens.rows(name)), "\(name)") }

  @Test(arguments: [
    ("perm-dangerous-rm-bypass", PromptDetector.Kind.bashCommand, "Do you want to proceed?"),
    ("perm-ask-rule-bypass", .bashCommand, "Do you want to proceed?"),
    ("perm-hook-ask", .bashCommand, "Do you want to proceed?"),
    ("perm-subagent-ask", .bashCommand, "Do you want to proceed?"),
    ("perm-background-bash-ask", .bashCommand, "Do you want to proceed?"),
  ])
  func eachPermissionPromptIsFound(name: String, kind: PromptDetector.Kind, question: String) throws {
    let p = try prompt(name)
    #expect(p.kind == kind)
    #expect(p.question == question)
    #expect(p.footer, "its footer is a real shape")
  }

  @Test func theAgentsOwnQuestionIsFound() throws {
    #expect(try prompt("perm-askuserquestion").kind == .question)
  }

  /// The four real frames, three seconds apart (t = 0, 3, 6, 9), through the watcher: announced exactly once, within those frames. The
  /// countdown changes every one of them; unmasked, no two frames agree for 5 s and it would never be announced.
  @Test func theTickingCountdownIsAnnouncedExactlyOnce() throws {
    var w = PromptWatch()
    var announced = 0
    var at = 0.0
    for name in ts {
      if case .appeared = w.observe(try prompt(name), at: at) { announced += 1 }
      at += 3
    }
    #expect(announced == 1)
    #expect(w.current != nil)
  }

  /// The countdown is screen text: an agent's echo, or a file it prints, can put any digits after "automatically block". A number
  /// near Int.max used to be multiplied unchecked, which ended the app on every look while the row was on the pane. It is bounded.
  @Test(arguments: [
    "9223372036854775807:00", "153722867280912931:00", "99999999999999999999999999:59", "9223372036854775807 seconds", "9223372036854775807s",
    "99999999999999999999999999 seconds",
  ])
  func aCountdownOfAnySizeIsReadWithoutEndingTheApp(n: String) throws {
    let row = " \u{26A0} Claude Code will automatically block this request in \(n), to avoid it type something"
    let masked = PromptDetector.maskCountdown(["echo", row])
    let s = try #require(masked.seconds, "\(n)")
    #expect(s >= 0 && s <= PromptDetector.countdownCap, "\(n): \(s)")
    #expect(!masked.rows[1].contains("9223372036854775807") || n.hasPrefix("9999"), "\(masked.rows[1])")
    _ = PromptDetector.detect(["some output", row, ""])  // every look runs this on whatever the pane shows
    // and inside a prompt, through to the line the thread gets
    let rule = String(repeating: "\u{2500}", count: 60)
    let p = try #require(PromptDetector.detect([rule, " Do you want to proceed?", row, " \u{276F} 1. Yes", "   2. No", " Esc to cancel"]), "\(n)")
    let line = SupervisorNotice.workerPromptLine(prompt: p)
    #expect(line.hasPrefix("This thread's session is waiting on a") && line.contains("automatically in about 1440 min"), "\(line)")
  }

}
