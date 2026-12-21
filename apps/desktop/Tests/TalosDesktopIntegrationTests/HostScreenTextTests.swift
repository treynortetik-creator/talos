import Testing

@testable import TalosSupervisor

/// Issue 1431: an agent that exited at the start left a blank "Starting" pane. The window now says what the dead run printed and how it ended.
@Suite struct HostScreenTextTests {
  @Test func aLiveScreenIsShownAsItIs() {
    let exit = ExitInfo(pid: 5, code: 1, signal: nil, lastRows: ["old error"])
    #expect(HostScreenText.shown(rows: ["Welcome", "> "], lastExit: exit) == "Welcome\n> ")
  }

  @Test func aDeadRunsLastOutputAndExitCodeShowWhileTheNewRunHasDrawnNothing() {
    let exit = ExitInfo(pid: 5, code: 1, signal: nil, lastRows: ["Error: boom"])
    let s = HostScreenText.shown(rows: [], lastExit: exit)
    #expect(s.contains("Error: boom"))
    #expect(s.contains("exited with code 1"))
  }

  @Test func anExitThatPrintedNothingStillSaysSo() {
    let s = HostScreenText.shown(rows: [], lastExit: ExitInfo(pid: 5, code: 1, signal: nil, lastRows: []))
    #expect(s.contains("exited with code 1"))
    #expect(s.contains("printed nothing"))
  }

  @Test func aSignalDeathNamesNoCodeButSaysItEnded() {
    let s = HostScreenText.shown(rows: [], lastExit: ExitInfo(pid: 5, code: nil, signal: 0, lastRows: []))
    #expect(s.contains("ended"))
    #expect(!s.contains("code"))
  }

  @Test func noExitAndNoRowsIsTheNoSessionLine() {
    #expect(HostScreenText.shown(rows: [], lastExit: nil) == HostScreenText.nothingYet)
  }

  @Test func theMenuTailNamesAFailedRunButNotAFirstStartOrACleanExit() {
    #expect(HostScreenText.menuTail(lastExit: nil) == "")
    #expect(HostScreenText.menuTail(lastExit: ExitInfo(pid: 5, code: 0, signal: nil)) == "")
    #expect(HostScreenText.menuTail(lastExit: ExitInfo(pid: 5, code: 1, signal: nil)) == " · last run exited with code 1")
    #expect(HostScreenText.menuTail(lastExit: ExitInfo(pid: 5, code: nil, signal: 0)) == " · last run was stopped")
  }
}
