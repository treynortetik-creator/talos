import Foundation
import Testing

@testable import TalosDesktopCore

/// #1393: when the app offers "Replace the old background helper", what the notice after a replace is made of, and when Start again asks
/// the helper's install again.
@Suite("Background helper replace")
struct SuperviseHelperReplaceTests {
  static let old1 = "The old background helper would not stop, so the app did not replace it."
  static let old2 = "The old background helper was still stopping, so the app did not finish replacing it."
  static let other = [
    "", "The background helper is already set up for another Talos home, so the app did not change it.", "talos-app was not found",
    "timed out", "It could not be set up; the details are in the log.",
  ]

  @Test func theButtonShowsOnlyForTheOldHelperLines() {
    for l in [Self.old1, Self.old2, Self.old1 + "\nsecond line"] {
      #expect(SuperviseAgent.offersReplace(problem: l))
      #expect(SuperviseAgent.menuOffersReplace(.notLoaded, problem: l))
      #expect(SuperviseAgent.menuOffersReplace(.idle, problem: l))
      // R1-1: an older kit's helper shares the label and reads as running; the refusal line still stands, so the offer does
      #expect(SuperviseAgent.menuOffersReplace(.running(pid: 4), problem: l), "the old helper reads as running")
      let lines = SuperviseAgent.menuLines(.running(pid: 4), problem: l)
      #expect(!lines.contains(SuperviseAgent.menuLine(.running(pid: 4))), "no \"running\" line while the refusal stands: \(lines)")
      #expect(lines == [SuperviseAgent.problemLine(l)!])
    }
    for l in Self.other {
      #expect(!SuperviseAgent.offersReplace(problem: l), Comment(rawValue: l))
      #expect(!SuperviseAgent.menuOffersReplace(.notLoaded, problem: l), Comment(rawValue: l))
    }
  }

  @Test func startAgainAsksTheInstallAgainWhenAProblemIsOnFileOrTheHelperIsNotRunning() {
    #expect(SuperviseAgent.needsReinstall(problem: Self.old1, state: .running(pid: 1)))
    #expect(SuperviseAgent.needsReinstall(problem: "", state: .notLoaded))
    #expect(SuperviseAgent.needsReinstall(problem: "", state: .idle))
    #expect(!SuperviseAgent.needsReinstall(problem: "", state: .running(pid: 1)))
  }

}
