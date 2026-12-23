import Foundation
import TalosDesktopCore

/// The thread sessions' half of the app updater's quiet rule (`AutoUpdater`): the same quiet as a restart on update waits for
/// (`updateQuiet`: no turn, nothing owed or asking the owner, no draft, no key in an attached client lately, the pane silent).
extension WorkerManager {
  /// Why the thread sessions are not quiet now (empty: quiet), and each running session's pane process, to look under for background
  /// work. A session starting, stopping or busy is not quiet; a parked or stopped one has nothing running. `staleHoldAfter`: the launch
  /// catch-up's look, where a stale hold of a live session falls through (`updateQuiet`).
  public func autoUpdateLook(staleHoldAfter: Double? = nil) -> (notQuiet: [UpdateWaitReason], panes: [Int32]) {
    queue.sync {
      var why: [UpdateWaitReason] = []
      var panes: [Int32] = []
      for id in rt.keys.sorted() {
        guard let r = rt[id] else { continue }
        if r.adoptPending {
          why.append(.thread(id: id, .beingAdopted))
          continue
        }
        if (r.entry.state == "live" || r.entry.state == "busy") && deafPointerStuck(id, r) {
          // a pane Talos cannot type into, flagged as such, with no turn of ours: its repainting is not work (#1588). Background work
          // under it is still looked for (its pane is listed).
          if r.pgid > 0 { panes.append(r.pgid) }
          continue
        }
        switch r.entry.state {
        case "live":
          if r.pgid > 0 { panes.append(r.pgid) }
          if !updateQuiet(id, staleAfter: staleHoldAfter) { why.append(.thread(id: id, .busy)) }
        case "starting", "busy", "stopping":
          if r.pgid > 0 { panes.append(r.pgid) }
          why.append(.thread(id: id, UpdateWaitReason.ThreadHold(rawValue: r.entry.state) ?? .busy))  // this branch's three states are holds
        default: continue
        }
      }
      // a restart on update under way is work too
      if updateState.current != nil { why.append(.threadRestartUnderWay) }
      return (why, panes)
    }
  }

  /// The one case #1588 names: the deaf-thread alarm has flagged this thread as one that cannot be typed into, and a pointer owed to it is being
  /// refused by the guard right now (that retry, plus the pane repainting, is all the "busy" is). No turn of ours runs in it, nothing asks the
  /// owner, and nobody has typed in an attached client for `keysQuiet`. Any other deaf pane still holds: a turn Talos did not start (the owner
  /// typing, Claude starting one by itself) cannot be told from the repainting. Known gap, accepted: a pointer delivered before the screen
  /// went strange leaves a deaf, repainting thread with nothing owed; it holds as before, and the owner is told of it after 3 give-ups.
  private func deafPointerStuck(_ id: String, _ r: Runtime) -> Bool {
    guard r.deaf.watch.noticed, !r.deaf.silent, r.pendingPointer, DeafWatch.isDeaf(why: r.deaf.lastWhy),
      let refusedAt = r.deaf.lastRefusalAwake, awake() - refusedAt < Self.refusalWins,
      r.entry.turn_started_at == nil, !r.enterOwed, !r.owed.leftover, r.needsYouPrompt == nil,
      r.promptWatch.current == nil, r.heldPrompt == nil, r.entry.dialog == nil,
      let keys = clientActivities(id, fresh: true)
    else { return false }
    let t = now()
    return !keys.contains { t - $0 < updateRestart.keysQuiet }
  }
}
