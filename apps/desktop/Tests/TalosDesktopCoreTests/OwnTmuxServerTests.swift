import Foundation
import Testing

@testable import TalosDesktopCore

/// Reset may signal this user's own `tmux -L talos` server and nothing else.
@Suite("Reset signals only this user's own talos server")
struct OwnTmuxServerTests {
  let me: UInt32 = 501
  let server = "tmux -L talos -f /x/tmux.conf new-session -d -s agent"

  func pick(_ lsof: String, _ ps: String, socket: String = "talos") -> [Int32] {
    OwnTmuxServer.pidsToSignal(holders: OwnTmuxServer.parseLsof(lsof), ps: OwnTmuxServer.parsePs(ps), socket: socket, uid: me)
  }

  @Test func theUsersOwnServerIsFound() {
    #expect(pick("p100\nctmux\nu501\n", "100 501 /opt/homebrew/bin/\(server)\n") == [100])
  }

  @Test func aServerOnAnotherSocketIsNeverPicked() {
    // lsof even lists it (as if the path matched), but its own argv names another socket
    #expect(pick("p200\nctmux\nu501\n", "200 501 tmux -L other new-session -d\n").isEmpty)
    #expect(pick("p200\nctmux\nu501\n", "200 501 tmux -L talos2 new-session -d\n").isEmpty)
    #expect(pick("p200\nctmux\nu501\n", "200 501 tmux new-session -d -s talos\n").isEmpty)
  }

  @Test func aServerOfAnotherUserIsNeverPicked() {
    #expect(pick("p300\nctmux\nu0\n", "300 0 tmux -L talos new-session -d\n").isEmpty)
    // lsof says ours, ps says another user's: still nothing
    #expect(pick("p300\nctmux\nu501\n", "300 0 tmux -L talos new-session -d\n").isEmpty)
    #expect(pick("p300\nctmux\nu0\n", "300 501 tmux -L talos new-session -d\n").isEmpty)
  }

  @Test func anotherProgramHoldingThePathOrAnUnreadableRowIsNeverPicked() {
    #expect(pick("p400\ncpython\nu501\n", "400 501 python -L talos\n").isEmpty)
    #expect(pick("p500\nctmux\nu501\n", "999 501 tmux -L talos new-session\n").isEmpty)
    #expect(pick("p1\nctmux\nu501\n", "1 501 tmux -L talos new-session\n").isEmpty)
  }

  @Test func onlyTheHolderIsPickedNotEveryTmuxOfTheName() {
    let ps = "100 501 \(server)\n101 501 tmux -L talos attach-session -t agent\n102 501 tmux -L talos new-session -d\n"
    #expect(pick("p100\nctmux\nu501\n", ps) == [100])
  }

  @Test func socketNamesAreOnePlainFileName() {
    #expect(OwnTmuxServer.socketPath(socket: "talos", uid: 501) == "/tmp/tmux-501/talos")
    for bad in ["", "../talos", "a/b", "/etc/passwd", ".hidden", "a..b", "talos name"] {
      #expect(OwnTmuxServer.socketPath(socket: bad, uid: 501) == nil, "\(bad)")
      #expect(OwnTmuxServer.pidsToSignal(holders: [.init(pid: 9, command: "tmux", uid: 501)], ps: [.init(pid: 9, uid: 501, command: "tmux -L \(bad)")], socket: bad, uid: 501).isEmpty)
    }
  }

  @Test func anAppFolderWithASpaceStillCountsAsTmux() {
    let ps = "100 501 /Users/alex/My Apps/Talos.app/Contents/Helpers/tmux -L talos -f /x/tmux.conf new-session -d\n"
    #expect(pick("p100\nctmux\nu501\n", ps) == [100])
    #expect(pick("p100\nctmux\nu501\n", "100 501 /Users/alex/My Apps/tmuxer -L talos new-session\n").isEmpty)
    #expect(pick("p100\nctmux\nu501\n", "100 501 /Users/alex/My Apps/tmux -L talosx new-session\n").isEmpty)
  }

  @Test func lsofOutputParses() {
    let out = "p12\ncbash\nu501\np99\nctmux\nu0\n"
    #expect(OwnTmuxServer.parseLsof(out) == [.init(pid: 12, command: "bash", uid: 501), .init(pid: 99, command: "tmux", uid: 0)])
  }
}
