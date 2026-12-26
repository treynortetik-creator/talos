import Foundation
import Testing
import TalosDesktopCore

@testable import TalosSupervisor

/// What a failed start says on screen: plain words for each cause, with the raw one kept for the log.
@Suite("A failed start in plain words")
struct StopTextTests {
  private func words(_ why: String) -> String { Supervisor.StopReason.startFailed(why).plainSentence }

  @Test func eachCauseTheOwnerCanFixHasItsOwnPlainSentenceAndAnyOtherKeepsItsCauseForTheLog() {
    let known = [
      "claude was not found (claude_path auto)", "the agent folder /home/alex/agent does not exist", SupervisorNotice.sessionIdInvalid,
      SupervisorNotice.anotherInstanceDetail, SupervisorNotice.configUnreadableShort, MainRuntimeChoice.earlierAgentLine,
      Supervisor.ownPaneRunningLine, "Talos could not end the other agent (pid 42). Quit it yourself, then press Start.", "\(BundledPython.heldPrefix) (x)",
    ]
    let generic = words("posix_spawn 2")
    let said = known.map(words)
    #expect(Set(said + [generic]).count == known.count + 1, "\(said)")
    for s in said { #expect(!s.contains("claude_path") && !s.contains("pid") && !s.contains("desktop.json"), "\(s)") }
    for why in ["", "tmux: open terminal failed: not a terminal", "posix_spawn 2"] {
      let r = Supervisor.StopReason.startFailed(why)
      #expect(r.plainSentence == generic && r.startCause == nil && r.startDetail == why)
    }
  }
}
