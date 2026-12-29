import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("Talos home change")
struct TalosHomeChangeTests {
  @Test func aNewHomeMovesTheWorkersOnlyWhenNoneMayBeRunning() {
    #expect(TalosHomeChange.plan(built: "/home/alex/.config/talos/app", wanted: "/home/alex/th", workersMayRun: false) == .move)
    #expect(TalosHomeChange.plan(built: "/home/alex/.config/talos/app", wanted: "/home/alex/th", workersMayRun: true) == .restartNeeded)
  }
}
