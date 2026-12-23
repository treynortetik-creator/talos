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

  @Test func theReasonComesWithTheAlarmAndATakeoverIsToldTheSameWay() {
    let why = RelayTrouble(reason: "It is stopped.", fix: "Start it.")
    var w = MainWatch()
    var s = status(connected: false, closeCode: 1006)
    s.relayTrouble = why
    w.observe(status: s, paneOutputAt: nil, awakeNow: 0)
    w.observe(status: s, paneOutputAt: nil, awakeNow: MainRestartContract.relayDownS)
    #expect(w.relayDown(awakeNow: MainRestartContract.relayDownS).trouble == why)
    #expect(w.relayDown(awakeNow: MainRestartContract.relayDownS).takenOver == false)

    var over = MainWatch()
    over.observe(status: status(connected: true), paneOutputAt: nil, awakeNow: 0)
    s.unseenOldestAt = Date()
    over.observeTakenOver(s, awakeNow: 10)
    #expect(over.relayDown(awakeNow: 10).down == false, "a short takeover says nothing")
    over.observeTakenOver(s, awakeNow: 10 + MainRestartContract.relayDownS)
    let down = over.relayDown(awakeNow: 10 + MainRestartContract.relayDownS)
    #expect(down.down && down.trouble == why && down.takenOver)
    #expect(over.unseen == nil, "the frozen status starts no message alarm")
    over.observe(status: status(connected: true), paneOutputAt: nil, awakeNow: 400)
    #expect(over.relayDown(awakeNow: 400).down == false)
    // back, then an outage of its own: no longer a takeover
    over.observe(status: s, paneOutputAt: nil, awakeNow: 410)
    over.observe(status: s, paneOutputAt: nil, awakeNow: 410 + MainRestartContract.relayDownS)
    let later = over.relayDown(awakeNow: 410 + MainRestartContract.relayDownS)
    #expect(later.down && !later.takenOver)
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

  /// "thanks": Main prints the message and a short turn, calls no tool, and goes quiet. That is a Main that read it. The message's
  /// own line, drawn within a moment of it (tmux counts in whole seconds), is not a turn.
  @Test func aPaneThatPrintedAfterTheMessageIsReading() {
    let told = Date(timeIntervalSince1970: 1_000)
    var w = MainWatch()
    w.observe(status: status(unseen: told), paneOutputAt: told.addingTimeInterval(3), awakeNow: 0)
    #expect(w.notReading(awakeNow: 10_000) == nil)
    var drawn = MainWatch()
    drawn.observe(status: status(unseen: told), paneOutputAt: told.addingTimeInterval(1), awakeNow: 0)
    #expect(drawn.notReading(awakeNow: 10_000) == told)
  }

  @Test func aDamagedBridgeConfigIsNamedAndAGoodOrMissingOneIsNot() {
    let why = BridgeConfigCheck.problem(Data("{not json".utf8), path: "/home/alex/.config/talos/app/config.json")
    #expect(why?.contains("config.json") == true && why?.contains("damaged") == true)
    #expect(BridgeConfigCheck.problem(Data("[1,2]".utf8), path: "p") != nil, "the bridge wants an object")
    #expect(BridgeConfigCheck.problem(Data(#"{"v":1}"#.utf8), path: "p") == nil)
    #expect(BridgeConfigCheck.problem(nil, path: "p") == nil)
  }
}
