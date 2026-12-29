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

  @Test func onlyTheHolderIsPickedNotEveryTmuxOfTheName() {
    let ps = "100 1 501 \(server)\n101 1 501 tmux -L talos attach-session -t agent\n102 1 501 tmux -L talos new-session -d\n"
    #expect(pick("p100\nctmux\nu501\n", ps) == [100])
  }
}
