import Foundation
import Testing

@testable import TalosDesktopCore

/// #1655: the app lifts only a marker that says the app's own "Quit and stop" wrote it, on the SDK, with "Start my agent when Talos opens" on.
@Suite("Quit-stop memory")
struct QuitStopMemoryTests {
  let quit = Data("2026-12-15T01:11:00.000Z\nstopped-by: owner-quit\n".utf8)
  let plain = Data("2026-12-15T01:11:00.000Z\n".utf8)
  let agent = Data("2026-12-15T01:11:00.000Z\nstopped-by: agent session\n".utf8)

  @Test func onlyTheQuitsMarkerIsTheQuits() {
    #expect(QuitStopMemory.isQuitMarker(quit))
    #expect(!QuitStopMemory.isQuitMarker(plain))
    #expect(!QuitStopMemory.isQuitMarker(agent))
    #expect(!QuitStopMemory.isQuitMarker(nil))
    #expect(SdkMainStop.ownerStopMarker(quit), "it is still the owner's Stop to the helper")
  }

  @Test func theQuitsMarkerIsLiftedAtTheNextOpen() {
    #expect(QuitStopMemory.liftsOnLaunch(marker: quit, startOnOpen: true, relaunch: false, onSdk: true))
  }

  @Test func nothingElseIsLifted() {
    #expect(!QuitStopMemory.liftsOnLaunch(marker: nil, startOnOpen: true, relaunch: false, onSdk: true))
    #expect(!QuitStopMemory.liftsOnLaunch(marker: plain, startOnOpen: true, relaunch: false, onSdk: true), "the owner's own Stop stands")
    #expect(!QuitStopMemory.liftsOnLaunch(marker: agent, startOnOpen: true, relaunch: false, onSdk: true))
    #expect(!QuitStopMemory.liftsOnLaunch(marker: quit, startOnOpen: false, relaunch: false, onSdk: true))
    #expect(!QuitStopMemory.liftsOnLaunch(marker: quit, startOnOpen: true, relaunch: true, onSdk: true))
    #expect(!QuitStopMemory.liftsOnLaunch(marker: quit, startOnOpen: true, relaunch: false, onSdk: false))
  }

  @Test func theQuitsStopIsSentWithTheQuitFlag() {
    #expect(SuperviseAgent.quitStopArguments == ["supervise", "stop", "--quit"])
  }

  /// The launch path itself: the controller's init starts the lift (the init cannot be run with a configured folder in a test).
  @Test func theControllersInitStartsTheLiftAfterTheInstall() throws {
    let desktop = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let src = try String(contentsOf: desktop.appendingPathComponent("Sources/TalosDesktop/SupervisorController.swift"), encoding: .utf8)
    let after = try #require(src.range(of: "startSuperviseAgent()"))
    #expect(src[after.upperBound...].prefix(600).contains("startSdkMainAfterQuitStop(relaunch: relaunch)"), "init no longer lifts a quit's Stop")
    let host = try String(contentsOf: desktop.appendingPathComponent("Sources/TalosDesktop/SuperviseAgentHost.swift"), encoding: .utf8)
    #expect(host.contains("await SuperviseAgentHost.shared.whenInstalled()"), "the lift must wait for the install ask")
  }
}
