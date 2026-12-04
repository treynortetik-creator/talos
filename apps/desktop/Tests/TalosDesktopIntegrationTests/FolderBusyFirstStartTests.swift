import Testing
import TalosSupervisor

@testable import TalosDesktopCore

@Suite("The first start, blocked by another agent")
struct FolderBusyFirstStartTests {
  @Test func theFirstStartSaysWhereTheButtonIsForABlockThatCanBeEnded() {
    let b = TakeoverCheck.Blocker(resource: .folderAgent, holderPid: 1, sessionPid: 1, folder: "/x")
    let s = FirstStartCheck.state(phase: .blocked([b]), needsYou: nil, bridgeLive: false)
    guard case .failed(let words) = s else {
      Issue.record("\(s)")
      return
    }
    #expect(words.contains("Stop it and continue") && words.contains("in this folder") && !words.contains("Telegram"))
    #expect(MacWords.forbiddenWords(in: words).isEmpty)
    let other = TakeoverCheck.Blocker(resource: .channels, holderPid: 1, sessionPid: 1, folder: nil)
    #expect(FirstStartCheck.state(phase: .blocked([other]), needsYou: nil, bridgeLive: false) == .blocked)
  }

  @Test func aLeftoverTelegramConnectorGetsItsOwnSentence() {
    let b = TakeoverCheck.Blocker(resource: .telegram, holderPid: 7, sessionPid: 3, folder: nil, holderCommand: "bun")
    guard case .failed(let words) = FirstStartCheck.state(phase: .blocked([b]), needsYou: nil, bridgeLive: false) else {
      Issue.record("not failed")
      return
    }
    #expect(words.contains("Telegram") && !words.contains("in this folder") && words.contains("Stop it and continue"))
    #expect(MacWords.forbiddenWords(in: words).isEmpty)
  }
}
