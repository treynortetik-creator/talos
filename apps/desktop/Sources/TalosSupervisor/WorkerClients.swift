import Foundation
import TalosDesktopCore

/// Option C: who has a tmux client on a worker's session, and when it last typed. One `list-clients` for every session (the table), read
/// at the first need of a tick and kept for the rest of it (dropped like the pane table, on anything sent that is not a read). A guard that
/// stands right before a key asks for a fresh one (`fresh`): a key is never sent on an attached client's activity of a moment ago.
extension WorkerManager {
  /// The times (wall seconds) each person's client of this worker's session last typed: empty when none is attached. nil when that cannot be
  /// read, which is never "nobody is typing": every caller treats it as it always has.
  func clientActivities(_ id: String, fresh: Bool = false) -> [Double]? {
    let kept: TmuxCommands.ClientTable?
    if !fresh, tickReads.active, let read = tickReads.clients {
      kept = read.table
    } else {
      let cmds = TmuxCommands(tmux: options.tmux, socket: options.socket, configPath: options.tmuxConf)
      let result = run(cmds.listAllClients())
      let table = result.ok && !result.timedOut ? TmuxCommands.parseClientTable(result.out) : nil
      if tickReads.active { tickReads.clients = TickReads.Clients(table: table) }
      kept = table
    }
    guard let table = kept else { return nil }
    let name = WorkerSpec.tmuxName(id)
    // asked per session, a session that is not there was an error, not "no clients": the table of panes says so, and when it cannot be read
    // nothing is known of the session (never "nobody is typing")
    guard let panes = paneTableRead().table else { return nil }
    if panes.lookup(session: name, paneId: nil) == .sessionAbsent { return nil }
    switch table.clients(session: name) {
    case .times(let t): return t
    case .unreadable: return nil
    }
  }
}
