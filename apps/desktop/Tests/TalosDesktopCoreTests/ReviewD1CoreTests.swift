import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Review D1: dev-channel guard")
struct ReviewD1GuardTests {
  func decide(_ rows: [String], approved: [String]) -> AutoConfirmGuard.Decision {
    // `approved` is now the channels this launch's argv passed
    AutoConfirmGuard.decide(
      AutoConfirmGuard.Inputs(
        enabled: true, isMain: true, launchedChannels: approved, screen: DialogMatcher.classify(rows), launchChanged: false, secondsSinceSpawn: 1,
        confirmsThisStart: 0, clientsMayBeTyping: false, loop: CrashLoop(), now: 100))
  }

  @Test func anExtraChannelWrappedOntoTheNextRowIsNotHidden() {
    var rows = devDialog(channels: "server:talos-app,")
    let at = rows.firstIndex { $0.contains("Channels:") }!
    rows.insert(" server:talos-app-evil", at: at + 1)
    #expect(decide(rows, approved: ["server:talos-app"]) != .confirm, "a wrapped extra channel was auto-confirmed")
  }

  @Test func channelNamesCompareByteForByte() {
    let approved = "server:caf\u{00E9}"  // é precomposed
    let shown = "server:cafe\u{0301}"  // e + combining acute: different bytes, different MCP server name
    #expect(Array(approved.utf8) != Array(shown.utf8))
    #expect(decide(devDialog(channels: shown), approved: [approved]) != .confirm, "canonically-equal lookalike confirmed")
  }
}
