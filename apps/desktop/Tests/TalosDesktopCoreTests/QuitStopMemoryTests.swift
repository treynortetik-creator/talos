import Foundation
import Testing

@testable import TalosDesktopCore

/// #1655: the app lifts only a marker that says the app's own "Quit and stop" wrote it, on the SDK, with "Start Talos when the app opens" on.
@Suite("Quit-stop memory")
struct QuitStopMemoryTests {
  let quit = Data("2026-12-15T01:11:00.000Z\nstopped-by: owner-quit\n".utf8)
  let plain = Data("2026-12-15T01:11:00.000Z\n".utf8)
  let agent = Data("2026-12-15T01:11:00.000Z\nstopped-by: agent session\n".utf8)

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

  @Test func anAgentThatRunsInItsWindowEndsTheOldStop() {
    func over(_ m: Data?, up: Bool = true, fellBack: Bool = false) -> Bool {
      QuitStopMemory.isOverInWindow(marker: m, windowUp: up, fellBack: fellBack)
    }
    #expect(over(quit) && over(plain))
    #expect(!over(nil) && !over(quit, up: false) && !over(quit, fellBack: true))
  }
}
