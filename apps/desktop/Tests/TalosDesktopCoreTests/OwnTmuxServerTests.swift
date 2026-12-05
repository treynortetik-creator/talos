import Foundation
import Testing

@testable import TalosDesktopCore

/// Reset may signal this user's own `tmux -L talos` server and nothing else.
@Suite("Reset signals only this user's own talos server")
struct OwnTmuxServerTests {
  let me: UInt32 = 501
  let server = "tmux -L talos -f /x/tmux.conf new-session -d -s agent"

  /// The kernel's look at a fake pid, from the `ps` row it was listed with: a real tmux at /x/tmux whose argv is the row's own words.
  func looks(_ rows: [OwnTmuxServer.ProcessRow]) -> (Int32) -> OwnTmuxServer.ProcessLook {
    { pid in
      rows.first { $0.pid == pid }.map { .process(executable: "/x/tmux", argv: $0.command.split(separator: " ").map(String.init)) } ?? .gone
    }
  }

  func pick(_ lsof: String, _ ps: String, socket: String = "talos") -> [Int32] {
    let rows = OwnTmuxServer.parsePs(ps)
    return OwnTmuxServer.pidsToSignal(holders: OwnTmuxServer.parseLsof(lsof), ps: rows, socket: socket, uid: me, inspect: looks(rows)) ?? []
  }

  func look(_ exe: String, _ command: String) -> OwnTmuxServer.ProcessLook {
    .process(executable: exe, argv: command.split(separator: " ").map(String.init))
  }

  /// One holder row of 100 whose kernel look is `look`; nil: the look could not be completed.
  func pickLook(_ look: OwnTmuxServer.ProcessLook, _ command: String, socket: String = "talos") -> [Int32]? {
    OwnTmuxServer.pidsToSignal(
      holders: [.init(pid: 100, command: "tmux", uid: me)], ps: [.init(pid: 100, ppid: 1, uid: me, command: command)], socket: socket, uid: me,
      inspect: { _ in look })
  }

  func scan(_ rows: [OwnTmuxServer.ProcessRow], socket: String = "talos", inspect: ((Int32) -> OwnTmuxServer.ProcessLook)? = nil) -> [Int32]? {
    OwnTmuxServer.pidsRunningSocket(ps: rows, socket: socket, uid: me, inspect: inspect ?? looks(rows))
  }

  @Test func aProgramThatOnlyQuotesTmuxIsNeverPicked() {
    // the program text ends in tmux, but the process really runs the shell or the editor
    let shell = "sh -c exec /x/tmux -L talos attach"
    #expect(pickLook(look("/bin/sh", shell), shell) == [])
    #expect(pickLook(look("/usr/bin/vim", "vim notes/tmux -L talos"), "vim notes/tmux -L talos") == [])
    #expect(scan([.init(pid: 100, ppid: 1, uid: me, command: shell)], inspect: { _ in self.look("/bin/sh", shell) }) == [])
    #expect(scan([.init(pid: 100, ppid: 1, uid: me, command: "vim notes/tmux -L talos")], inspect: { _ in self.look("/usr/bin/vim", "vim notes/tmux -L talos") }) == [])
  }

  @Test func aScriptNamedTmuxIsNotTmux() {
    // run by its shebang the process is the interpreter, whatever the script is called
    let cmd = "/Users/alex/bin/tmux -L talos new-session -d"
    #expect(pickLook(look("/bin/bash", cmd), cmd) == [])
    #expect(pickLook(look("/opt/homebrew/Cellar/tmux/3.8/bin/tmux", cmd), cmd) == [100])
  }

  @Test func aRealTmuxInAFolderWithASpaceStillMatches() {
    let exe = "/Users/alex/My Apps/Talos.app/Contents/Helpers/tmux"
    let cmd = "\(exe) -L talos -f /x/tmux.conf new-session -d"
    let argv = [exe, "-L", "talos", "-f", "/x/tmux.conf", "new-session", "-d"]
    #expect(pickLook(.process(executable: exe, argv: argv), cmd) == [100])
    #expect(scan([.init(pid: 100, ppid: 1, uid: me, command: cmd)], inspect: { _ in .process(executable: exe, argv: argv) }) == [100])
  }

  /// The owner's default tmux server, started in a way that quotes the words on its command line: really tmux, same user, parent 1, but its argv
  /// does not start `-L talos`. It carries every unrelated tmux session the owner has.
  @Test func theOwnersOtherTmuxServerThatOnlyQuotesTheWordsIsNeverPicked() {
    let cmd = "tmux new-session -d /opt/homebrew/bin/tmux -L talos attach -t agent"
    #expect(pickLook(look("/opt/homebrew/bin/tmux", cmd), cmd) == [])
    #expect(scan([.init(pid: 100, ppid: 1, uid: me, command: cmd)]) == [])
    // -L later in the argv, or another socket first, is not this server either
    let late = "tmux -f /x/tmux.conf -L talos new-session -d"
    #expect(pickLook(look("/opt/homebrew/bin/tmux", late), late) == [])
    let other = "tmux -L talos2 new-session -d -s talos"
    #expect(pickLook(look("/opt/homebrew/bin/tmux", other), other) == [])
  }

  /// A process that exists but whose executable or argv cannot be read (its program file was deleted under it by an upgrade) is a failed look.
  @Test func aProcessThatCannotBeReadIsAFailedLookNeverNotTmux() {
    let cmd = "/opt/homebrew/Cellar/tmux/3.7/bin/tmux -L talos -f /x/tmux.conf new-session -d"
    #expect(pickLook(.unreadable, cmd) == nil)
    #expect(scan([.init(pid: 100, ppid: 1, uid: me, command: cmd)], inspect: { _ in .unreadable }) == nil)
    // gone is not unreadable: it ended between the two reads
    #expect(pickLook(.gone, cmd) == [])
  }

  @Test func theKernelsLookReadsARealProcess() {
    guard case .process(let exe, let argv) = OwnTmuxServer.look(pid: getpid()) else { Issue.record("could not look at this process"); return }
    #expect(!exe.isEmpty && !argv.isEmpty)
    #expect(OwnTmuxServer.look(pid: 99_999_999) == .gone)
  }

  @Test func aTmuxClientWithALiveParentIsNotAServer() {
    let server = OwnTmuxServer.ProcessRow(pid: 100, ppid: 1, uid: me, command: "tmux -L talos -f /x/tmux.conf new-session -d")
    let client = OwnTmuxServer.ProcessRow(pid: 101, ppid: 4242, uid: me, command: "tmux -L talos has-session -t =agent")
    #expect(scan([client]) == [])
    #expect(scan([client, server]) == [100])
  }

  @Test func psRowsCarryTheParent() {
    let rows = OwnTmuxServer.parsePs("  100     1   501 tmux -L talos new-session -d\n  101  4242   501 tmux -L talos has-session\n")
    #expect(rows.map(\.ppid) == [1, 4242])
    #expect(rows[1].command == "tmux -L talos has-session")
  }

  @Test func theUsersOwnServerIsFound() {
    #expect(pick("p100\nctmux\nu501\n", "100 1 501 /opt/homebrew/bin/\(server)\n") == [100])
  }

  @Test func aServerOnAnotherSocketIsNeverPicked() {
    // lsof even lists it (as if the path matched), but its own argv names another socket
    #expect(pick("p200\nctmux\nu501\n", "200 1 501 tmux -L other new-session -d\n").isEmpty)
    #expect(pick("p200\nctmux\nu501\n", "200 1 501 tmux -L talos2 new-session -d\n").isEmpty)
    #expect(pick("p200\nctmux\nu501\n", "200 1 501 tmux new-session -d -s talos\n").isEmpty)
  }

  @Test func aServerOfAnotherUserIsNeverPicked() {
    #expect(pick("p300\nctmux\nu0\n", "300 1 0 tmux -L talos new-session -d\n").isEmpty)
    // lsof says ours, ps says another user's: still nothing
    #expect(pick("p300\nctmux\nu501\n", "300 1 0 tmux -L talos new-session -d\n").isEmpty)
    #expect(pick("p300\nctmux\nu0\n", "300 1 501 tmux -L talos new-session -d\n").isEmpty)
  }

  @Test func anotherProgramHoldingThePathOrAnUnreadableRowIsNeverPicked() {
    #expect(pick("p400\ncpython\nu501\n", "400 1 501 python -L talos\n").isEmpty)
    #expect(pick("p500\nctmux\nu501\n", "999 1 501 tmux -L talos new-session\n").isEmpty)
    #expect(pick("p1\nctmux\nu501\n", "1 1 501 tmux -L talos new-session\n").isEmpty)
  }

  @Test func onlyTheHolderIsPickedNotEveryTmuxOfTheName() {
    let ps = "100 1 501 \(server)\n101 1 501 tmux -L talos attach-session -t agent\n102 1 501 tmux -L talos new-session -d\n"
    #expect(pick("p100\nctmux\nu501\n", ps) == [100])
  }

  @Test func socketNamesAreOnePlainFileName() {
    #expect(OwnTmuxServer.socketPath(socket: "talos", uid: 501) == "/tmp/tmux-501/talos")
    for bad in ["", "../talos", "a/b", "/etc/passwd", ".hidden", "a..b", "talos name"] {
      #expect(OwnTmuxServer.socketPath(socket: bad, uid: 501) == nil, "\(bad)")
      #expect(OwnTmuxServer.pidsToSignal(holders: [.init(pid: 9, command: "tmux", uid: 501)], ps: [.init(pid: 9, ppid: 1, uid: 501, command: "tmux -L \(bad)")], socket: bad, uid: 501, inspect: { _ in .unreadable }) == [])
    }
  }

  @Test func anAppFolderWithASpaceStillCountsAsTmux() {
    let ps = "100 1 501 /Users/alex/My Apps/Talos.app/Contents/Helpers/tmux -L talos -f /x/tmux.conf new-session -d\n"
    let exe = "/Users/alex/My Apps/Talos.app/Contents/Helpers/tmux"
    let argv = [exe, "-L", "talos", "-f", "/x/tmux.conf", "new-session", "-d"]
    #expect(OwnTmuxServer.pidsToSignal(holders: OwnTmuxServer.parseLsof("p100\nctmux\nu501\n"), ps: OwnTmuxServer.parsePs(ps), socket: "talos", uid: me, inspect: { _ in .process(executable: exe, argv: argv) }) == [100])
    #expect(pick("p100\nctmux\nu501\n", "100 1 501 /Users/alex/My Apps/tmuxer -L talos new-session\n").isEmpty)
    #expect(pick("p100\nctmux\nu501\n", "100 1 501 /Users/alex/My Apps/tmux -L talosx new-session\n").isEmpty)
  }

  @Test func lsofOutputParses() {
    let out = "p12\ncbash\nu501\np99\nctmux\nu0\n"
    #expect(OwnTmuxServer.parseLsof(out) == [.init(pid: 12, command: "bash", uid: 501), .init(pid: 99, command: "tmux", uid: 0)])
  }
}
