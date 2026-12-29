import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("tmux pane table")
struct TmuxPaneTableTests {
  static func row(_ session: String, _ pane: String, pid: Int = 4101, dead: Int = 0, activity: Int = 1_700_000_000, mode: Int = 0, active: Bool = true) -> String {
    "\(pane)|\(dead == 1 ? "" : String(pid))|\(dead)|\(dead == 1 ? "0" : "")||\(activity)|1699999000|\(mode)|\(active ? 1 : 0)|\(active ? 1 : 0)|\(session)"
  }

  @Test func aSessionWithTwoPanesIsReadByItsActiveOne() {
    let t = TmuxCommands.parsePaneTable(
      [Self.row("t-alpha", "%3", pid: 11, active: false), Self.row("t-alpha", "%5", pid: 55, active: true)].joined(separator: "\n"))
    guard case .state(let s) = t.lookup(session: "t-alpha", paneId: nil) else {
      Issue.record("no state")
      return
    }
    #expect(s.pid == 55, "the pane `=t-alpha:` names is the active one")
    guard case .state(let own) = t.lookup(session: "t-alpha", paneId: "%3") else {
      Issue.record("no state")
      return
    }
    #expect(own.pid == 11, "the supervised pane by its id, active or not")
  }

  // MARK: the clients table (`list-clients` for every session)

  @Test func aRowThatDoesNotReadMakesOnlyItsSessionUnreadable() {
    let t = TmuxCommands.parseClientTable("not-a-time t-alpha\n1700000100 t-bravo\n t-cedar\n1700000200 t-alpha\n")
    #expect(t?.clients(session: "t-alpha") == .unreadable)
    #expect(t?.clients(session: "t-bravo") == .times([1_700_000_100]))
    #expect(t?.clients(session: "t-cedar") == .unreadable)
    #expect(TmuxCommands.parseClientActivity("not-a-time\n1700000200\n") == nil)
  }

  @Test func aRowWithNoSessionAtAllCouldBeAnyonesSoNothingIsKnown() {
    #expect(TmuxCommands.parseClientTable("1700000100 t-alpha\n\n1700000100 t-bravo\n") == nil)
    #expect(TmuxCommands.parseClientTable("1700000100\n") == nil)
  }
}
