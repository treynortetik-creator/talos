import Foundation
import TalosDesktopCore

/// The owner's "Reset and start": ends THIS user's own server for this host's socket, and nothing else. Asked of `kill-server` first (tmux's own
/// way); a server that does not answer that is signalled, but only a process that passes `OwnTmuxServer.pidsToSignal` again right before each
/// signal: it holds this socket's file under this user's tmux folder, it is this user's, its real executable (the kernel's path, not `ps` text) is tmux, and its real argv starts `-L <this socket>`. Another socket, another
/// user's server or a program that merely quotes the words is never touched.
///
/// A look that FAILS (a path that cannot be resolved for a reason other than "it is not there", lsof or ps that errors or times out) is never "nothing is
/// there": it fails the reset, with nothing signalled, so no agent is started against a server that may still hang. A socket file that is gone under a
/// live server (a temp-folder cleaner) holds nothing for lsof to find, so that server is found by its own argv under the same rule: this user's, and
/// `tmux -L <this socket>` that is a server (its parent is launchd, so a short-lived `tmux -L <socket> has-session` client is not one). SIGKILL goes only to a process that was already sent SIGTERM. Every wait is short: at worst five looks of 6 s, the `kill-server`
/// of 5 s and the two signal waits (5 s), about 42 s in all (five looks and a 1 s pause before the last answer).
extension TmuxPtyHost {
  static let termWait: Double = 3
  static let killWait: Double = 2
  static let lookTimeout: Double = 3
  static let lastLookPause: Double = 1

  public func resetServer() -> TmuxResetOutcome {
    let socket = baseCommands.socket
    let uid = UInt32(getuid())
    guard let path = OwnTmuxServer.socketPath(socket: socket, uid: uid) else { return .failed("the socket name is not a plain one") }
    let couldNotLook = TmuxResetOutcome.failed("Talos could not look at what is running")
    guard ownServerPids(path: path, socket: socket, uid: uid) != nil else { return couldNotLook }  // nothing is asked of tmux or signalled blind
    _ = tmux(baseCommands.killServer(), timeout: 5)
    guard let listed = ownServerPids(path: path, socket: socket, uid: uid) else { return couldNotLook }
    if !listed.isEmpty {
      for pid in listed { sendSignal(pid, SIGTERM) }
      waitGone(listed, seconds: Self.termWait)
      // looked at again: a pid that is gone, or that is now something else, is not signalled; and one that was not sent SIGTERM (a server another
      // start made meanwhile) is not ours to kill
      guard let again = ownServerPids(path: path, socket: socket, uid: uid) else { return couldNotLook }
      let stubborn = again.filter { listed.contains($0) }
      for pid in stubborn { sendSignal(pid, SIGKILL) }
      waitGone(stubborn, seconds: Self.killWait)
    }
    forgetServerState()
    guard var left = ownServerPids(path: path, socket: socket, uid: uid) else { return couldNotLook }
    if !left.isEmpty {  // once more after a pause: a server that was just ended may still be leaving the process table
      usleep(UInt32(Self.lastLookPause * 1_000_000))
      guard let again = ownServerPids(path: path, socket: socket, uid: uid) else { return couldNotLook }
      left = again
    }
    return left.isEmpty ? .reset : .stillRunning
  }

  /// The pids that hold this user's socket file for `socket` and pass the rule, from a fresh read of `lsof` and `ps`. nil: a look failed, which
  /// says nothing about whether a server is there. Only lsof's own "found nothing" (exit 1, no output, no complaint) means nothing holds the file;
  /// a file that does not exist is looked for by argv.
  func ownServerPids(path: String, socket: String, uid: UInt32) -> [Int32]? {
    let env = ["PATH": "/usr/bin:/bin:/usr/sbin"]
    // lsof names a socket by its real path (/private/tmp/...): a path through the /tmp link matches nothing
    guard let resolved = realpath(path, nil) else {
      guard errno == ENOENT else { return nil }
      let p = runner(["/bin/ps", "-axo", "pid=,ppid=,uid=,command="], env, Self.lookTimeout)
      guard p.ok else { return nil }
      return OwnTmuxServer.pidsRunningSocket(ps: OwnTmuxServer.parsePs(p.out), socket: socket, uid: uid, inspect: inspect)
    }
    let real = String(cString: resolved)
    free(resolved)
    let l = runner(["/usr/sbin/lsof", "-nP", "-a", "-U", "-F", "pcu", "--", real], env, Self.lookTimeout)
    if l.timedOut { return nil }
    if l.status != 0 { return l.status == 1 && l.out.isEmpty && l.err.isEmpty ? [] : nil }
    let p = runner(["/bin/ps", "-axo", "pid=,ppid=,uid=,command="], env, Self.lookTimeout)
    guard p.ok else { return nil }
    return OwnTmuxServer.pidsToSignal(holders: OwnTmuxServer.parseLsof(l.out), ps: OwnTmuxServer.parsePs(p.out), socket: socket, uid: uid, inspect: inspect)
  }

  private func waitGone(_ pids: [Int32], seconds: Double) {
    let until = Date().addingTimeInterval(seconds)
    while Date() < until, pids.contains(where: { kill($0, 0) == 0 }) { usleep(100_000) }
  }
}
