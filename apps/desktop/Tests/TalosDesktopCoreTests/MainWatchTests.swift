import Foundation
import Testing
@testable import TalosDesktopCore

/// Main running with its bridge live, and still nobody hears the owner: the relay is out of reach, or Main stopped reading.
@Suite struct MainWatchTests {
  private func status(connected: Bool = true, closeCode: Int? = nil, unseen: Date? = nil) -> BridgeStatus {
    var s = BridgeStatus(
      pid: 42, mode: .live, relayConnected: connected, lastConnectAt: nil, lastCloseCode: closeCode, queueDepth: 0,
      permissionRelay: false, updatedAt: Date())
    s.unseenOldestAt = unseen
    return s
  }

  @Test func theRelayDownIsToldOnlyAfterTheContractsWaitAndClearsOnReconnect() {
    var w = MainWatch()
    w.observe(status: status(connected: false, closeCode: 4001), paneOutputAt: nil, awakeNow: 0)
    w.observe(status: status(connected: false, closeCode: 4001), paneOutputAt: nil, awakeNow: MainRestartContract.relayDownS - 1)
    #expect(w.relayDown(awakeNow: MainRestartContract.relayDownS - 1).down == false)
    let down = w.relayDown(awakeNow: MainRestartContract.relayDownS)
    #expect(down.down && down.closeCode == 4001)
    w.observe(status: status(connected: true), paneOutputAt: nil, awakeNow: 200)
    #expect(w.relayDown(awakeNow: 500).down == false)
  }

  @Test func aMessageWaitingWithAStillPaneIsNotReadingAndClearsWhenTaken() {
    let printed = Date(timeIntervalSince1970: 1_000)
    let told = printed.addingTimeInterval(5)
    var w = MainWatch()
    w.observe(status: status(unseen: told), paneOutputAt: printed, awakeNow: 0)
    #expect(w.notReading(awakeNow: MainRestartContract.unseenS - 1) == nil)
    #expect(w.notReading(awakeNow: MainRestartContract.unseenS) == told)
    // any tool call clears the field: the episode is over
    w.observe(status: status(unseen: nil), paneOutputAt: printed, awakeNow: 400)
    #expect(w.notReading(awakeNow: 1_000) == nil)
  }
}
