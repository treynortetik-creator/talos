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

  // MARK: the way out of a failed Connect this Mac

}
