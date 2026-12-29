import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor

@Suite("Pairing state sees an agent on the SDK")
struct PairingStateSdkTests {
  private func status(_ phase: Supervisor.Phase, runtime: MainRuntime?, sdkUp: Bool) -> Supervisor.Status {
    var s = Supervisor.Status(host: .tmux)
    s.phase = phase
    s.mainRuntime = runtime
    s.sdkMainUp = sdkUp
    return s
  }

  @Test func sdkMainUpWithNoPaneIsRunning() {
    let s = status(.idle, runtime: .sdk, sdkUp: true)
    #expect(s.pairingState == .running)
    #expect(PairingBlock.decide(s.pairingState) == .proceed)
  }

  @Test func nothingUpIsNotRunning() {
    #expect(status(.idle, runtime: .sdk, sdkUp: false).pairingState == .notRunning(reason: nil))
    #expect(status(.idle, runtime: .cli, sdkUp: true).pairingState == .notRunning(reason: nil), "the SDK flag alone counts only on the SDK runtime")
    #expect(status(.idle, runtime: nil, sdkUp: false).pairingState == .notRunning(reason: nil))
  }
}
