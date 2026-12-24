import Foundation
import Testing
import TalosDesktopCore

@testable import TalosSupervisor

/// What a failed start says on screen: plain words for each cause, with the raw one kept for the log.
@Suite("A failed start in plain words")
struct StopTextTests {
  private func words(_ why: String) -> String { Supervisor.StopReason.startFailed(why).plainSentence }

  @Test func eachCauseTheOwnerCanFixHasItsOwnSentence() {
    #expect(words("claude was not found (claude_path auto)") == "Talos can\u{2019}t find Claude on this Mac. Install it, then try again.")
    #expect(words("the agent folder /home/alex/agent does not exist") == "Your agent\u{2019}s folder is missing. Put it back or choose another.")
    #expect(words(SupervisorNotice.sessionIdInvalid).contains("Start a new conversation"))
    #expect(words(SupervisorNotice.anotherInstanceDetail).contains("Another copy of Talos"))
    #expect(words(SupervisorNotice.configUnreadableShort).contains("settings file"))
    #expect(words(MainRuntimeChoice.earlierAgentLine).contains("earlier agent"))
    #expect(words(Supervisor.ownPaneRunningLine).contains("already running"))
    #expect(words("Talos could not end the other agent (pid 42). Quit it yourself, then press Start.").contains("Quit it yourself"))
  }

  @Test func anythingElseIsOneSentenceAndTheCauseStaysInTheReason() {
    for why in ["", "tmux: open terminal failed: not a terminal", "posix_spawn 2"] {
      let r = Supervisor.StopReason.startFailed(why)
      #expect(r.plainSentence.contains("Show the Mac app\u{2019}s log") && r.startCause == nil)
      #expect(r.startDetail == why)
    }
    for why in ["claude was not found (claude_path auto)", "Talos could not end the other agent (pid 42). Quit it", SupervisorNotice.sessionIdInvalid] {
      let s = words(why)
      #expect(!s.contains("claude_path") && !s.contains("pid") && !s.contains("desktop.json"), "\(s)")
    }
  }
}
