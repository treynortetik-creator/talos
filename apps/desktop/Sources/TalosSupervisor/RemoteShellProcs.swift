import Darwin
import Foundation

/// What a remote shell leaves behind when it ends: every process it started, wherever job control put it. A login shell gives each background
/// job a group of its own, a job may ignore SIGHUP, and a program may start a session of its own, so signalling the shell's group (or the
/// terminal's foreground group) is not enough. The family of a shell is every process in its session plus every descendant of any of them, found
/// by walking the parent links of the machine's process list.
///
/// A process is named by its pid AND the time it started, so a signal sent a moment later never reaches a different process that was given the
/// same pid. A process that was started by a descendant that has since exited, and that left the session, has no parent left to find it by: that
/// is the limit of this walk (the sandbox of the owner's Mac is the other half).
enum RemoteShellProcs {
  struct Proc: Hashable {
    var pid: pid_t
    var started: UInt64  // microseconds since the epoch, as the kernel stamped it
  }

  struct Entry {
    var ppid: pid_t
    var started: UInt64
  }

  /// Every process on the machine: pid, parent and start time.
  static func snapshot() -> [pid_t: Entry] {
    var pids = [pid_t](repeating: 0, count: 4096)
    var n = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size))
    if n > 0, Int(n) >= pids.count - 16 {  // a busy machine: ask again with room for more
      pids = [pid_t](repeating: 0, count: Int(n) * 2 + 1024)
      n = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size))
    }
    var out: [pid_t: Entry] = [:]
    for pid in pids.prefix(max(0, Int(n))) where pid > 0 {
      var info = proc_bsdinfo()
      let got = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, Int32(MemoryLayout<proc_bsdinfo>.size))
      guard got == Int32(MemoryLayout<proc_bsdinfo>.size) else { continue }
      out[pid] = Entry(ppid: pid_t(info.pbi_ppid), started: UInt64(info.pbi_start_tvsec) * 1_000_000 + UInt64(info.pbi_start_tvusec))
    }
    return out
  }

  /// When `pid` started, or nil when there is no such process.
  static func started(of pid: pid_t) -> UInt64? {
    var info = proc_bsdinfo()
    guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, Int32(MemoryLayout<proc_bsdinfo>.size)) == Int32(MemoryLayout<proc_bsdinfo>.size) else { return nil }
    return UInt64(info.pbi_start_tvsec) * 1_000_000 + UInt64(info.pbi_start_tvusec)
  }

  /// The family of the shell `leader` (it started its own session, so its pid is its session id; `leaderStarted` is when it started): every
  /// process of that session, every descendant of the shell and of those, and the shell itself while it is alive. A session id is taken only
  /// while it is certainly ours: the shell is alive and still the process it was, or it is gone (a session keeps its id until its last member
  /// ends, so a process that carries it is a member of this shell's session). When the pid has been given to another process the session id
  /// means nothing here and only descendants are taken.
  static func family(leader: pid_t, leaderStarted: UInt64, snapshot snap: [pid_t: Entry]) -> [Proc] {
    guard leader > 1 else { return [] }
    let own = getpid()
    var members: Set<pid_t> = []
    let sameShell = snap[leader] != nil && leaderStarted != 0 && snap[leader]?.started == leaderStarted
    if sameShell { members.insert(leader) }
    if sameShell || snap[leader] == nil {
      for pid in snap.keys where pid > 1 && pid != leader && getsid(pid) == leader { members.insert(pid) }
    }
    members.remove(own)
    return grow(members, snapshot: snap)
  }

  /// `members` and every descendant of any of them, until nothing new is found (each process has one parent, so this ends).
  private static func grow(_ start: Set<pid_t>, snapshot snap: [pid_t: Entry]) -> [Proc] {
    let own = getpid()
    var members = start
    var grew = true
    while grew {
      grew = false
      for (pid, e) in snap where pid > 1 && pid != own && !members.contains(pid) && members.contains(e.ppid) {
        members.insert(pid)
        grew = true
      }
    }
    return members.compactMap { pid in snap[pid].map { Proc(pid: pid, started: $0.started) } }
  }

  /// The members of `procs` that are still the same processes now: same pid, same start time.
  static func alive(_ procs: [Proc], snapshot snap: [pid_t: Entry]) -> [Proc] {
    procs.filter { snap[$0.pid]?.started == $0.started }
  }

  /// The family again, for the SIGKILL pass: what is left of the first one, whatever it has started since, and a fresh look at the session and
  /// its descendants. The fresh look is not gated on a survivor: a member started after the first walk, whose parent then exited (a job's HUP
  /// handler that forks a child and exits), keeps the session id and has no parent to be found by.
  static func familyOfSurvivors(_ earlier: [Proc], leader: pid_t, leaderStarted: UInt64, snapshot snap: [pid_t: Entry]) -> [Proc] {
    var members = Set(alive(earlier, snapshot: snap).map(\.pid))
    for p in family(leader: leader, leaderStarted: leaderStarted, snapshot: snap) { members.insert(p.pid) }
    members.remove(getpid())
    return grow(members, snapshot: snap)
  }

  /// `sig` to each of `procs` (never to pid 1 or this process).
  static func signal(_ procs: [Proc], _ sig: Int32) {
    let own = getpid()
    for p in procs where p.pid > 1 && p.pid != own { kill(p.pid, sig) }
  }
}
