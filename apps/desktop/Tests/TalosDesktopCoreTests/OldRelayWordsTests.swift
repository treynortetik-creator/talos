import Foundation
import Testing

@testable import TalosDesktopCore

// #1362: what the owner reads about an earlier server setup, and the flow's way out of a failed Connect this Mac.

@Suite("An old server setup: the words and the way out")
struct OldRelayWordsTests {
  private static let folder = "~/.config/talos/app/app-old-2026-12-13"

  @Test func theWarningSaysPairedPhonesStopConnectingAndNamesTheRealHiddenFolder() {
    let w = JoinCopy.oldServerWarning(folder: Self.folder)
    #expect(w.contains("Phones paired with this Mac will stop connecting until they are paired again"))
    #expect(w.contains(Self.folder) && w.contains("hidden folder"))
    #expect(!w.contains("~/Talos") && !w.contains("in your Talos folder"))
    #expect(w.contains("nothing is deleted"))
  }

  @Test func theAfterMoveNoteSaysTheSameThings() {
    let n = JoinCopy.oldServerMoved(folder: Self.folder)
    #expect(n.contains("Phones paired with this Mac will stop connecting until they are paired again"))
    #expect(n.contains(Self.folder) && !n.contains("in your Talos folder"))
  }

  @Test func theOtherLinesNameTheHiddenFolderOrSayWhyTheServerStayed() {
    #expect(JoinCopy.oldServerLeftInPlace.contains("left an old server setup in place because it may still be in use"))
    #expect(JoinCopy.oldServerStuck(folder: Self.folder).contains(Self.folder))
    #expect(!JoinCopy.oldServerStuck(folder: Self.folder).contains("in your Talos folder"))
  }

  @Test func everyLineIsInTheCleanListAndFreeOfDevelopersWords() {
    let lines = [
      JoinCopy.oldServerWarning(folder: Self.folder), JoinCopy.oldServerMoved(folder: Self.folder), JoinCopy.oldServerNotMoved,
      JoinCopy.oldServerLeftInPlace, JoinCopy.oldServerStuck(folder: Self.folder), OnboardingCopy.setUpWithoutServer,
    ]
    for l in lines {
      #expect(MacWords.forbiddenWords(in: l).isEmpty, Comment(rawValue: l))
    }
    #expect(JoinCopy.all.contains(JoinCopy.oldServerWarning(folder: "~/.config/talos/app/app-old-2026-12-13")))
    #expect(JoinCopy.all.contains(JoinCopy.oldServerLeftInPlace))
    #expect(OnboardingCopy.all.contains(OnboardingCopy.setUpWithoutServer))
  }

  // MARK: the way out of a failed Connect this Mac

  private func failedMac() -> OnboardingFlow {
    var f = OnboardingFlow()
    let ready = ReadyFacts(claude: .init(found: true, version: "2.2.0", tooOld: false), account: .init(signedIn: true))
    for e in [OnboardingFlow.Event.getStarted, .downloadDone, .readinessFacts(ready), .startPressed, .agentUp(hasServer: true, thisMacPinned: false), .macFailed(OnboardingCopy.macFailed)] {
      f.apply(e)
    }
    return f
  }

  @Test func setUpWithoutAServerFromAFailedMacConnectionEndsSetupWithoutAServer() {
    var f = failedMac()
    #expect(f.step == .thisMac && f.mac == .failed(OnboardingCopy.macFailed))
    #expect(f.apply(.setUpWithoutServer) == [.finish])
    #expect(f.step == .hello && f.choseLocalSetup)
  }

  @Test func setUpWithoutAServerDoesNothingWhileConnectingOrOnOtherSteps() {
    var f = failedMac()
    f.apply(.macTryAgain)  // working again
    #expect(f.apply(.setUpWithoutServer).isEmpty)
    #expect(f.step == .thisMac && !f.choseLocalSetup)
    var g = OnboardingFlow()
    #expect(g.apply(.setUpWithoutServer).isEmpty)
  }
}
