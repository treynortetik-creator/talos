import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("Background helper replace")
struct SuperviseHelperReplaceTests {
  static let old1 = "The old background helper would not stop, so the app did not replace it."

  @Test func startAgainAsksTheInstallAgainWhenAProblemIsOnFileOrTheHelperIsNotRunning() {
    #expect(SuperviseAgent.needsReinstall(problem: Self.old1, state: .running(pid: 1)))
    #expect(SuperviseAgent.needsReinstall(problem: "", state: .notLoaded))
    #expect(SuperviseAgent.needsReinstall(problem: "", state: .idle))
    #expect(!SuperviseAgent.needsReinstall(problem: "", state: .running(pid: 1)))
  }
}
