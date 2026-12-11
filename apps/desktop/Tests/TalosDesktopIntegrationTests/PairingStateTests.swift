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

  @Test func aRunningPaneIsUnchanged() {
    #expect(status(.running, runtime: .cli, sdkUp: false).pairingState == .running)
    #expect(status(.starting, runtime: .cli, sdkUp: false).pairingState == .starting)
  }

  @Test func nothingUpIsNotRunning() {
    #expect(status(.idle, runtime: .sdk, sdkUp: false).pairingState == .notRunning(reason: nil))
    #expect(status(.idle, runtime: .cli, sdkUp: true).pairingState == .notRunning(reason: nil), "the SDK flag alone counts only on the SDK runtime")
    #expect(status(.idle, runtime: nil, sdkUp: false).pairingState == .notRunning(reason: nil))
  }
}
