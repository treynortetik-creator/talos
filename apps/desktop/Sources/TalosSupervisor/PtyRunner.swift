import Foundation

/// Runs one command on a pseudo-terminal, for the owner-only `talos-app` commands that refuse without a terminal (`devices`, `adopt`,
/// a start that stands for the owner). The command leads its own process group, as `ProcessRunner.runInOwnGroup` does, so a time limit
/// ends the command AND everything it started (a hung bun or node under a wrapper would otherwise keep the terminal open, and the
/// reader with it). Output is the terminal's merged stdout and stderr.
public enum PtyRunner {
  public enum Outcome: Equatable, Sendable {
    /// The command ended on its own: its exit status (128 + n when a signal n ended it) and what it printed.
    case finished(status: Int32, text: String)
    /// The time limit ran out: the group was ended; `text` is what it printed up to then.
    case timedOut(text: String)
    /// Nothing ran: no terminal could be made, or the program could not be started.
    case couldNotRun(String)
  }

  public static func run(_ argv: [String], env: [String: String], timeout: Double) -> Outcome {
    guard let exe = argv.first else { return .couldNotRun("no command") }
    var master: Int32 = -1
    var slave: Int32 = -1
    guard openpty(&master, &slave, nil, nil, nil) == 0 else { return .couldNotRun("no terminal could be made") }
    var attr: posix_spawnattr_t?
    posix_spawnattr_init(&attr)
    defer { posix_spawnattr_destroy(&attr) }
    ChildSignals.configure(&attr, flags: POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_CLOEXEC_DEFAULT)
    posix_spawnattr_setpgroup(&attr, 0)  // a new group led by the child
    var fa: posix_spawn_file_actions_t?
    posix_spawn_file_actions_init(&fa)
    defer { posix_spawn_file_actions_destroy(&fa) }
    for fd: Int32 in [0, 1, 2] { posix_spawn_file_actions_adddup2(&fa, slave, fd) }
    let cArgs = argv.map { strdup($0) } + [nil]
    let cEnv = env.map { strdup("\($0.key)=\($0.value)") } + [nil]
    defer { (cArgs + cEnv).forEach { free($0) } }
    var pid: pid_t = 0
    let rc = posix_spawn(&pid, exe, &fa, &attr, cArgs, cEnv)
    close(slave)  // our copy; the child's own makes the master read end of file (or EIO) when the group is gone
    guard rc == 0 else {
      close(master)
      return .couldNotRun("could not start \(exe) (error \(rc))")
    }
    let box = OutputBox()
    let done = DispatchSemaphore(value: 0)
    let fd = master  // a constant the reader closure can capture
    // The reader owns the master and closes it when it stops (this thread never does: a close under a read could hit a reused number).
    // It is told to stop through `box`, so a terminal some process outside the group still holds can never keep it for good.
    DispatchQueue.global(qos: .userInitiated).async {
      box.set(ProcessRunner.drain(fd, until: box), isOut: true)
      close(fd)
      done.signal()
    }
    var status: Int32 = 0
    func reaped() -> Bool { waitpid(pid, &status, WNOHANG) == pid }
    var timedOut = false
    var ended = reaped()
    let deadline = Date().addingTimeInterval(timeout)
    while !ended {
      if Date() >= deadline {
        timedOut = true
        killpg(pid, SIGTERM)
        let grace = Date().addingTimeInterval(2)
        while !ended, Date() < grace { usleep(20_000); ended = reaped() }
        break
      }
      usleep(20_000)
      ended = reaped()
    }
    // whatever the leader left in its group goes too, so no terminal stays open and nothing keeps running
    killpg(pid, SIGKILL)
    if !ended {
      let last = Date().addingTimeInterval(2)
      while !ended, Date() < last { usleep(20_000); ended = reaped() }
    }
    if done.wait(timeout: .now() + 3) == .timedOut {
      box.stop()  // a holder outside the group (its own session): keep what was read, let the reader go
      _ = done.wait(timeout: .now() + 1)
    }
    let text = String(decoding: box.get().0, as: UTF8.self).replacingOccurrences(of: "\r\n", with: "\n")
    if timedOut { return .timedOut(text: text) }
    guard ended else { return .timedOut(text: text) }  // would not die even for SIGKILL: report it as the hang it is
    let code: Int32 = (status & 0x7f) == 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f)
    return .finished(status: code, text: text)
  }
}
