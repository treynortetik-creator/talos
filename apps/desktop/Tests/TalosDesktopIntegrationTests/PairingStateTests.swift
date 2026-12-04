import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor

@Suite("Pairing state from the supervisor")
struct PairingStateTests {
  @Test func theSupervisorsPhaseDecidesWhetherAPairingMayStart() {
    #expect(Supervisor.Phase.running.pairingState == .running)
    #expect(Supervisor.Phase.starting.pairingState == .starting)
    #expect(Supervisor.Phase.cleaningUp.pairingState == .starting)
    #expect(Supervisor.Phase.waitingToRestart.pairingState == .starting)
    #expect(Supervisor.Phase.idle.pairingState == .notRunning(reason: nil))
    #expect(Supervisor.Phase.stopping.pairingState == .notRunning(reason: nil))
    #expect(Supervisor.Phase.stopped(.user).pairingState == .notRunning(reason: nil), "stopped on purpose: no scary reason")
    if case .notRunning(let r) = Supervisor.Phase.stopped(.crashLoop).pairingState {
      #expect(r == "The agent kept crashing, so Talos stopped restarting it.")
    } else { Issue.record("a crash loop is not running") }
    // a relay that is down never makes a running agent look stopped: only the phase is read
    #expect(PairingBlock.decide(Supervisor.Phase.running.pairingState) == .proceed)
  }
}
