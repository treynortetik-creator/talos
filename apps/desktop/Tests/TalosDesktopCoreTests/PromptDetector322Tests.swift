import Foundation
import Testing
@testable import TalosDesktopCore

/// A background sub-agent's Bash ask as the real Claude Code 2.1.322 draws it (Fixtures/real-2.1.322, README): the owner's case of
/// 2026-11-11, where `This shell -c script runs rm and could not be checked` sat in a thread session's pane. Every screen here is a
/// capture; nothing is built by hand unless the test says SYNTHETIC.
@Suite("PromptDetector on the 2.1.322 sub-agent captures")
struct PromptDetector322Tests {
  static let dialogs = [
    "perm-subagent-rm-unchecked", "perm-subagent-rm-unchecked-cursor2", "perm-subagent-rm-two-agents", "perm-subagent-rm-queued-3",
    "perm-subagent-rm-queued-4", "perm-subagent-rm-withheld",
  ]
  func rows(_ name: String) throws -> [String] { try RealScreens.rows(name, in: "real-2.1.322") }
  func prompt(_ name: String) throws -> PromptDetector.Prompt { try #require(PromptDetector.detect(try rows(name)), "\(name) is a prompt") }

  @Test(arguments: dialogs)
  func theSubAgentsBashAskIsFoundAsABashCommand(name: String) throws {
    let screen = try rows(name)
    #expect(screen.contains { $0.contains("Bash command \u{00B7} from the talos-builder agent") }, "control: the capture has the sub-agent header")
    #expect(screen.contains { $0.contains("This shell -c script runs rm and could not be checked") }, "control: and Claude Code's own rm check")
    let p = try prompt(name)
    #expect(p.kind == .bashCommand)
    #expect(p.title == "Bash command")
    #expect(p.question == "Do you want to proceed?")
    #expect(DialogMatcher.liveDialog(screen) == .none, "none of the known dialogs")
  }

  /// The watch on those frames, one look a second: the prompt is announced once, `settle` after it first showed, and the counter
  /// going from nothing to `1 of 3` to `1 of 4` neither holds it back nor announces it again.
  @Test func aCounterThatTicksNeitherHoldsThePromptBackNorAnnouncesItTwice() throws {
    let frames = try ["perm-subagent-rm-two-agents", "perm-subagent-rm-queued-3", "perm-subagent-rm-queued-4"].map { try rows($0) }
    var watch = PromptWatch()
    var appeared: [Double] = []
    for t in 0..<30 {
      let screen = frames[min(t / 3, 2)]  // the counter changes at 3 s and at 6 s
      if case .appeared = watch.observe(PromptDetector.detect(screen), at: Double(t), settle: 5) { appeared.append(Double(t)) }
    }
    #expect(appeared == [5])
  }

  /// 2.1.322 draws the background agents UNDER the idle box's status bar (`⏺ main`, `◯ talos-builder … 4s · ↓ 36 tokens`), so the
  /// status bar is no longer the last row. It is still the idle input box: not a prompt, and a prompt that was there is over.
  @Test(arguments: ["idle-agents-panel", "idle-after-esc"])
  func theIdleBoxWithTheAgentsPanelUnderItIsIdleAndNotAPrompt(name: String) throws {
    let screen = try rows(name)
    if name == "idle-agents-panel" {
      #expect(screen.last(where: { !$0.trimmingCharacters(in: .whitespaces).isEmpty })?.contains("talos-builder") == true, "control: the panel is the last row")
    }
    #expect(PromptDetector.detect(screen) == nil)
    #expect(PromptDetector.isIdle(screen))
  }
}

/// What counts as a tool's ask for the hold cap (`Prompt.isTool`), on real captures; a cut-off top is SYNTHETIC (rows dropped).
@Suite("PromptDetector: a tool's ask")
struct PromptToolAskTests {
  @Test(arguments: [
    ("real-2.1.322", "perm-subagent-rm-unchecked", true), ("real-2.1.322", "perm-subagent-rm-unchecked-cursor2", true),
    ("real-2.1.318", "bash-permission", true), ("real-2.1.318", "bash-permission-cursor2", true), ("real-2.1.318", "write-permission", true),
    ("real-2.1.318", "askuser-select", false), ("real-2.1.318", "perm-askuserquestion", false), ("real-2.1.318", "onboarding-theme", false),
  ])
  func aToolsAskIsOneAndTheOwnersOwnQuestionIsNot(dir: String, name: String, tool: Bool) throws {
    #expect(try #require(PromptDetector.detect(try RealScreens.rows(name, in: dir))).isTool == tool, "\(name)")
  }

  /// SYNTHETIC: the live pane's two status rows (a status line script's row, then the mode line with its hint pushed off by `3 shells`)
  /// above the agents' rows. Still the idle box. And the mode line's words inside a prompt's command say nothing.
  @Test func theModeLineWithoutItsHintUnderTheBoxIsIdle() throws {
    var rows = try RealScreens.rows("idle-agents-panel", in: "real-2.1.322")
    let at = try #require(rows.firstIndex { $0.contains("bypass permissions on") })
    rows[at] = "  \u{23F5}\u{23F5} bypass permissions on \u{00B7} 3 shells"
    rows.insert("  Opus 5.5 | \u{2588}\u{2588}\u{2591}\u{2591} 53% | 7d: 70%", at: at)
    #expect(PromptDetector.isIdle(rows))
    #expect(PromptDetector.detect(rows) == nil)
    let ask = try RealScreens.rows("perm-subagent-rm-withheld", in: "real-2.1.322").map {
      $0.contains("scripted test call") ? " echo bypass permissions on (shift+tab to cycle)" : $0
    }
    #expect(!PromptDetector.isIdle(ask), "a prompt is not idle, whatever its command says")
    #expect(PromptDetector.detect(ask)?.kind == .bashCommand)
  }
}
