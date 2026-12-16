import Testing

@testable import TalosDesktopCore

/// #1655: the SDK menu offers Start whenever the helper's Main is stopped, whatever "Start my agent when Talos opens" says.
@Suite("SDK menu Start")
struct SdkStartMenuTests {
  @Test func startIsOfferedWhileSdkMainIsStopped() {
    #expect(RestartAgentMenu.offersStart(configured: true, onSdk: true, sdkMainRunning: false, helperStopped: true))
  }

  @Test func startIsNotOfferedOtherwise() {
    #expect(!RestartAgentMenu.offersStart(configured: false, onSdk: true, sdkMainRunning: false, helperStopped: true))
    #expect(!RestartAgentMenu.offersStart(configured: true, onSdk: false, sdkMainRunning: false, helperStopped: true))
    #expect(!RestartAgentMenu.offersStart(configured: true, onSdk: true, sdkMainRunning: true, helperStopped: true), "Main is up")
    #expect(!RestartAgentMenu.offersStart(configured: true, onSdk: true, sdkMainRunning: false, helperStopped: false), "the helper has not said stopped")
  }
}
