import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

@testable import TalosDesktop

/// How Main's state is chosen for the Terminal screen and the Terminals window. Not gated: pure, no window and no process.
@MainActor
@Suite("Session list main state")
struct SessionListMainFactsTests {
  func state(configured: Bool = true, onSdk: Bool, up: Bool, phase: Supervisor.Phase = .idle) -> SessionSwitcher.MainState {
    SessionList.mainState(configured: configured, onSdk: onSdk, sdkMainUp: up, phase: phase)
  }

  @Test func notSetUpWinsOverTheSdk() {
    #expect(state(configured: false, onSdk: true, up: true) == .notSetUp)
  }

  @Test func anSdkMainThatIsUpIsRunningWhateverThePanePhaseSays() {
    #expect(state(onSdk: true, up: true, phase: .idle) == .running)
  }

  @Test func anSdkMainThatIsNotUpFallsBackToThePhase() {
    #expect(state(onSdk: true, up: false, phase: .idle) == .notStarted)
    #expect(state(onSdk: true, up: false, phase: .running) == .running)
  }

  @Test func aPaneMainIgnoresSdkMainUp() {
    #expect(state(onSdk: false, up: true, phase: .idle) == .notStarted)
  }

  @Test func theScreenIsForcedOffOnTheSdkOnly() {
    #expect(SessionList.screen(onSdk: true, hasScreen: true) == false)
    #expect(SessionList.screen(onSdk: false, hasScreen: true) == true)
    #expect(SessionList.screen(onSdk: false, hasScreen: false) == false)
  }
}
