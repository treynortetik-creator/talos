import Foundation
import Testing

@testable import TalosDesktopCore

/// What the Mac app's windows do for someone who has not finished setup.
@Suite("Before setup")
struct BeforeSetupTests {
  @Test func theDoorsGoToSetupOnlyWhileItIsUnfinished() {
    let cases: [(configured: Bool, pending: Bool, toSetup: Bool)] = [
      (false, false, true), (false, true, true), (true, true, true), (true, false, false),
    ]
    for c in cases {
      var opened: [String] = []
      let took = OnboardingLaunch.takesDoor(configured: c.configured, pending: c.pending) { opened.append($0) }
      #expect(took == c.toSetup && opened == (c.toSetup ? ["onboarding"] : []), "\(c)")
    }
  }

  @Test func quickMessageSendsToSetupUnlessItCanAlreadyBeWritten() {
    func gate(server: Bool, signedIn: Bool) -> ComposeGate? {
      ComposeGate.resolve(setUpNeeded: true, hasServer: server, signedIn: signedIn, page: .loading)
    }
    #expect(gate(server: false, signedIn: false) == .notSetUp)
    #expect(gate(server: true, signedIn: false) == .notSetUp)
    #expect(gate(server: true, signedIn: true) == nil)
  }

  @Test func onlyARealRefusalIsSaidToBeOne() {
    for refused in [false, true] {
      let row = PermissionsModel.rows(check: { _ in .missing }, saidNo: { _ in refused }).first { $0.kind == .microphone }
      #expect(row?.stateNote?.hasPrefix("You said no") == refused, "\(refused)")
    }
    for k in PermissionsModel.Kind.allCases {
      let unasked = PermissionsModel.stateNote(kind: k, state: .missing, action: .none) ?? ""
      #expect(!unasked.contains("You said no"), "\(k)")
    }
  }

  @Test func theAgentCardShowsItsTechnicalLinesOnlyWhenTheHelperIsNotRunning() {
    #expect(SuperviseAgent.cardLines(.running(pid: 1), problem: "", runtime: .cli).isEmpty)
    #expect(SuperviseAgent.cardLines(.idle, problem: "", runtime: .cli).count == 2)
    #expect(SuperviseAgent.cardLines(.running(pid: 1), problem: SuperviseAgent.oldHelperPrefix + " is in the way.", runtime: nil).count == 1)
  }
}
