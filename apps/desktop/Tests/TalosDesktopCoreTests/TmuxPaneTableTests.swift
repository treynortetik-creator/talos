import Foundation
import Testing

@testable import TalosDesktopCore

/// `list-panes -a`: every pane of every session in one launch, and what it says of one session or pane. A session that is not in it does
/// not exist; a row that does not read says nothing, and never "gone".
@Suite("tmux pane table")
struct TmuxPaneTableTests {
  /// pane|pid|dead|status|signal|activity|created|in_mode|pane_active|window_active|session
  static func row(_ session: String, _ pane: String, pid: Int = 4101, dead: Int = 0, activity: Int = 1_700_000_000, mode: Int = 0, active: Bool = true) -> String {
    "\(pane)|\(dead == 1 ? "" : String(pid))|\(dead)|\(dead == 1 ? "0" : "")||\(activity)|1699999000|\(mode)|\(active ? 1 : 0)|\(active ? 1 : 0)|\(session)"
  }

  @Test func theFormatNamesTheElevenFieldsTheParserReads() {
    #expect(TmuxCommands.paneTableFormat.split(separator: "|").count == 11)
    let c = TmuxCommands(tmux: "/x/tmux", socket: "talos", configPath: "/x/tmux.conf")
    #expect(c.listAllPanes() == ["/x/tmux", "-L", "talos", "-f", "/x/tmux.conf", "list-panes", "-a", "-F", TmuxCommands.paneTableFormat])
  }

  @Test func eachRowReadsLikeTheSessionsOwnPaneState() {
    let t = TmuxCommands.parsePaneTable([Self.row("t-alpha", "%3"), Self.row("t-bravo", "%4", pid: 4102, activity: 1_700_000_005)].joined(separator: "\n") + "\n")
    #expect(t.rows.count == 2)
    guard case .state(let a) = t.lookup(session: "t-alpha", paneId: nil), case .state(let b) = t.lookup(session: "t-bravo", paneId: "%4") else {
      Issue.record("rows did not read")
      return
    }
    #expect(a.pid == 4101 && !a.dead && a.paneId == "%3" && a.activity == 1_700_000_000)
    #expect(b.pid == 4102 && b.activity == 1_700_000_005)
  }

  @Test func aSessionThatIsNotInTheOutputDoesNotExist() {
    let t = TmuxCommands.parsePaneTable(Self.row("t-alpha", "%3") + "\n")
    #expect(t.lookup(session: "t-gone", paneId: nil) == .sessionAbsent)
    #expect(t.lookup(session: "t-gone", paneId: "%9") == .sessionAbsent)
    #expect(TmuxCommands.parsePaneTable("").lookup(session: "t-alpha", paneId: nil) == .sessionAbsent)
  }

  @Test func aPaneIdTheSessionDoesNotHoldIsAbsentNotTheSessionGone() {
    let t = TmuxCommands.parsePaneTable(Self.row("t-alpha", "%3") + "\n")
    #expect(t.lookup(session: "t-alpha", paneId: "%9") == .paneAbsent)
  }

  /// `-t %N` names the server's pane wherever it is: a pane id handed out again by a new server may be another session's.
  @Test func aPaneIdIsFoundWhereverItIs() {
    let t = TmuxCommands.parsePaneTable([Self.row("t-alpha", "%3", pid: 11), Self.row("t-bravo", "%4", pid: 22)].joined(separator: "\n"))
    guard case .state(let s) = t.lookup(session: "t-alpha", paneId: "%4") else {
      Issue.record("not found")
      return
    }
    #expect(s.pid == 22)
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

  @Test func aDeadPaneReadsDeadWithItsStatus() {
    let t = TmuxCommands.parsePaneTable(Self.row("t-alpha", "%3", dead: 1) + "\n")
    guard case .state(let s) = t.lookup(session: "t-alpha", paneId: "%3") else {
      Issue.record("no state")
      return
    }
    #expect(s.dead && s.pid == nil && s.exitStatus == 0)
  }

  @Test func aRowThatDoesNotReadIsUnreadableNeverGone() {
    // a live pane with no pid, and a row with a field missing (a session name with a `|` in it splits the same way)
    let t = TmuxCommands.parsePaneTable("%3||0|||1700000000|1699999000|0|1|1|t-alpha\n%4|77\n%6|4106|0|||1700000000|1699999000|0|1|1|t-cedar\n")
    #expect(t.lookup(session: "t-alpha", paneId: nil) == .unreadable)
    #expect(t.lookup(session: "t-alpha", paneId: "%3") == .unreadable)
    #expect(t.lookup(session: "t-bravo", paneId: nil) == .unreadable)
    #expect(t.lookup(session: "t-gone", paneId: nil) == .unreadable, "a row that names nobody may be this session's: never gone")
    guard case .state(let c) = t.lookup(session: "t-cedar", paneId: nil) else {
      Issue.record("a broken row of another session hid this one")
      return
    }
    #expect(c.pid == 4106)
  }

  @Test func onlyAskingTmuxIsARead() {
    let c = TmuxCommands(tmux: "/x/tmux", socket: "talos", configPath: "/x/tmux.conf", session: "t-alpha").withPane("%3")
    for argv in [c.paneState(), c.capturePane(), c.capturePaneEscaped(), c.hasSession(), c.listAllPanes(), c.listClientsActivity(), c.showOption("k"), c.paneInMode()] {
      #expect(TmuxCommands.isRead(argv), "\(argv)")
    }
    for argv in [c.sendEnter(), c.sendLiteral("x"), c.sendEnterUnlessInMode(), c.sendBytesLeavingMode([13]), c.killSession(), c.setOption("k", "v"), c.clearHistory(), c.cancelMode(), c.attach()] {
      #expect(!TmuxCommands.isRead(argv), "\(argv)")
    }
    #expect(!TmuxCommands.isRead(["/bin/ps"]))
  }

  // MARK: the clients table (`list-clients` for every session)

  @Test func theClientFormatAndArgv() {
    let c = TmuxCommands(tmux: "/x/tmux", socket: "talos", configPath: "/x/tmux.conf")
    #expect(c.listAllClients() == ["/x/tmux", "-L", "talos", "-f", "/x/tmux.conf", "list-clients", "-F", TmuxCommands.clientTableFormat])
    // the activity column is the one the per-session read has: the remote view's own client is a `V`
    #expect(TmuxCommands.clientTableFormat.contains("#{?#{==:#{client_termname},talos-view},V,#{client_activity}}"))
  }

  @Test func eachSessionGetsItsOwnClientsAndTheViewIsNotAPerson() {
    let t = TmuxCommands.parseClientTable("1700000100 t-alpha\nV t-alpha\nV t-bravo\n1700000200 t-cedar\n1700000300 t-cedar\n")
    #expect(t?.clients(session: "t-alpha") == .times([1_700_000_100]))
    #expect(t?.clients(session: "t-bravo") == .times([]), "only the remote view: nobody is typing")
    #expect(t?.clients(session: "t-cedar") == .times([1_700_000_200, 1_700_000_300]))
    #expect(t?.clients(session: "t-none") == .times([]), "no client attached has no row")
  }

  @Test func noOutputMeansNoClientsForAnySession() {
    #expect(TmuxCommands.parseClientTable("")?.clients(session: "t-alpha") == .times([]))
  }

  /// Same rows as `parseClientActivity` reads for one session: what does not read is unread, never "nobody".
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

  @Test func theTableAgreesWithThePerSessionReadOnTheSameRows() {
    for rows in [["1700000100"], ["V"], ["V", "1700000100", "1700000200"], []] {
      let table = TmuxCommands.parseClientTable(rows.map { "\($0) t-alpha" }.joined(separator: "\n") + (rows.isEmpty ? "" : "\n"))
      let one = TmuxCommands.parseClientActivity(rows.joined(separator: "\n") + (rows.isEmpty ? "" : "\n"))
      #expect(table?.clients(session: "t-alpha") == one.map { .times($0) }, "\(rows)")
    }
  }
}

/// A session name is whatever the owner or a tool called it: it may hold the table's own separators. The name is therefore the LAST column,
/// the one that takes the rest of the row.
@Suite("tmux pane table: names with separators")
struct TmuxPaneTableNameTests {
  @Test func theSessionNameIsTheLastColumnOfBothFormats() {
    #expect(TmuxCommands.paneTableFormat.hasSuffix("|#{session_name}"))
    #expect(TmuxCommands.clientTableFormat.hasSuffix(" #{client_session}"))
  }

  /// pane|pid|dead|status|signal|activity|created|in_mode|pane_active|window_active|session
  @Test func aSessionNameWithABarDoesNotBreakItsRow() {
    let t = TmuxCommands.parsePaneTable("%3|4101|0|||1700000000|1699999000|0|1|1|t-a|b\n%4|4102|0|||1700000000|1699999000|0|1|1|t-c\n")
    guard case .state(let s) = t.lookup(session: "t-a|b", paneId: nil) else {
      Issue.record("the row of a session named with a bar did not read: \(t.rows)")
      return
    }
    #expect(s.pid == 4101 && s.paneId == "%3")
    guard case .state(let c) = t.lookup(session: "t-c", paneId: nil) else {
      Issue.record("the next row did not read")
      return
    }
    #expect(c.pid == 4102)
  }

  @Test func aClientRowWithASpaceOrBarInItsSessionName() {
    let t = TmuxCommands.parseClientTable("1700000100 t-a b\n1700000200 t-c|d\nV t-c|d\n")
    #expect(t?.clients(session: "t-a b") == .times([1_700_000_100]))
    #expect(t?.clients(session: "t-c|d") == .times([1_700_000_200]))
  }
}
