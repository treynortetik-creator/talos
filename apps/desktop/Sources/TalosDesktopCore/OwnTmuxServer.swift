import Darwin
import Foundation

/// Which process may be signalled when the owner asks Talos to reset its background window: THIS user's own `tmux -L <socket>` server, and
/// nothing else. A pure decision over what `lsof` and `ps` printed, so every refusal is tested without a process:
/// - the process must HOLD the socket file `<tmp>/tmux-<uid>/<socket>` (what `lsof -U` on that one path lists), never be found by a name;
/// - it must be this user's (lsof's uid and ps's uid both equal ours);
/// - it must really BE tmux: the kernel's own path of the running executable (`proc_pidpath`) names `tmux`, not just argv text, which any
///   program can quote (`sh -c exec /x/tmux -L talos`, `vim notes/tmux -L talos`, a script named tmux: its executable is the shell);
/// - its real argv array (`KERN_PROCARGS2`) must start `-L <socket>` exactly, so a server on another socket (or the owner's own default server
///   that merely has those words further along its command line) is never touched;
/// - a process that exists but cannot be read (its program file deleted under it by an upgrade) is a FAILED look, not "not tmux": the caller
///   signals nothing and does not call it reset. The kernel keeps no identity of a deleted file that is safe to compare, so Talos does not guess.
public enum OwnTmuxServer {
  public struct Holder: Equatable, Sendable {
    public var pid: Int32
    public var command: String
    public var uid: UInt32
    public init(pid: Int32, command: String, uid: UInt32) {
      self.pid = pid
      self.command = command
      self.uid = uid
    }
  }

  public struct ProcessRow: Equatable, Sendable {
    public var pid: Int32
    public var ppid: Int32
    public var uid: UInt32
    public var command: String
    public init(pid: Int32, ppid: Int32, uid: UInt32, command: String) {
      self.pid = pid
      self.ppid = ppid
      self.uid = uid
      self.command = command
    }
  }

  /// A socket name that is one plain file name: never a path, never `..`.
  public static func isPlainSocketName(_ name: String) -> Bool {
    !name.isEmpty && name.count <= 64 && name.range(of: "^[A-Za-z0-9][A-Za-z0-9._-]*$", options: .regularExpression) != nil && !name.contains("..")
  }

  /// Where tmux puts a `-L <socket>` server's socket for this user (`tmux-<uid>` under the temp folder). nil when the name is not a plain one.
  public static func socketPath(socket: String, uid: UInt32, tmpDir: String = "/tmp") -> String? {
    guard isPlainSocketName(socket) else { return nil }
    return (tmpDir as NSString).appendingPathComponent("tmux-\(uid)/\(socket)")
  }

  /// `lsof -nP -F pcu -- <path>`: one `p<pid>`, `c<command>`, `u<uid>` field per line, a `p` line starting each process.
  public static func parseLsof(_ out: String) -> [Holder] {
    var found: [Holder] = []
    var pid: Int32?
    var command = ""
    var uid: UInt32?
    func flush() {
      if let p = pid, let u = uid { found.append(Holder(pid: p, command: command, uid: u)) }
      pid = nil
      command = ""
      uid = nil
    }
    for line in out.split(separator: "\n") {
      guard let tag = line.first else { continue }
      let rest = String(line.dropFirst())
      switch tag {
      case "p":
        flush()
        pid = Int32(rest)
      case "c": command = rest
      case "u": uid = UInt32(rest)
      default: break
      }
    }
    flush()
    return found
  }

  /// `ps -axo pid=,ppid=,uid=,command=`.
  public static func parsePs(_ out: String) -> [ProcessRow] {
    out.split(separator: "\n").compactMap { line in
      let parts = line.split(separator: " ", maxSplits: 3, omittingEmptySubsequences: true)
      guard parts.count == 4, let pid = Int32(parts[0]), let ppid = Int32(parts[1]), let uid = UInt32(parts[2]) else { return nil }
      return ProcessRow(pid: pid, ppid: ppid, uid: uid, command: String(parts[3]))
    }
  }

  /// The real executable of a running process, from the kernel (`proc_pidpath`); nil when it cannot be read (gone, or not ours).
  public static func executablePath(pid: Int32) -> String? {
    var buf = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
    guard proc_pidpath(pid, &buf, UInt32(buf.count)) > 0 else { return nil }
    return String(cString: buf)
  }

  /// What the kernel says about one process: nothing (gone, or only a zombie), a look that could not be completed, or its real executable and
  /// real argv array.
  public enum ProcessLook: Equatable, Sendable {
    case gone
    case unreadable
    case process(executable: String, argv: [String])
  }

  /// A real look at `pid`: `proc_pidpath` for the executable and `KERN_PROCARGS2` for argv. A process that exists but cannot be read (its program
  /// file was deleted under it: `proc_pidpath` then fails with ENOENT) is `.unreadable`, never "not tmux" and never "gone".
  public static func look(pid: Int32) -> ProcessLook {
    guard let b = ProcessInspect.basic(pid), !b.zombie else { return .gone }
    if let exe = executablePath(pid: pid), let args = ProcessInspect.procArgs(pid) { return .process(executable: exe, argv: args.argv) }
    guard let again = ProcessInspect.basic(pid), !again.zombie else { return .gone }  // it ended while being read
    return .unreadable
  }

  /// Whether a looked-at process is `tmux -L <socket> ...`: its real executable is named `tmux` (a script named tmux runs as its interpreter, and
  /// `sh -c ... tmux ...` as the shell) and its real argv starts `-L <socket>` exactly, so a tmux server whose argv merely quotes the words later
  /// on (`tmux new-session -d /x/tmux -L talos attach`) is the owner's other server, not this one. nil: could not be read.
  static func isServerOnSocket(_ look: ProcessLook, socket: String) -> Bool? {
    switch look {
    case .gone: return false
    case .unreadable: return nil
    case .process(let exe, let argv):
      return URL(fileURLWithPath: exe).lastPathComponent == "tmux" && argv.count >= 3 && argv[1] == "-L" && argv[2] == socket
    }
  }

  /// Whether `command` (a ps argv line) is a `tmux` whose first arguments are `-L <socket>`. The program is everything before the ` -L`, so an
  /// app folder with a space in its name still counts; it must still be named `tmux`.
  public static func runsSocket(_ command: String, socket: String) -> Bool {
    let marker = " -L \(socket)"
    guard let r = command.range(of: marker) else { return false }
    let after = command[r.upperBound...]
    guard after.isEmpty || after.hasPrefix(" ") else { return false }
    let program = String(command[..<r.lowerBound]).trimmingCharacters(in: .whitespaces)
    return !program.isEmpty && URL(fileURLWithPath: program).lastPathComponent == "tmux"
  }

  /// The pids of this user's own `tmux -L <socket>` SERVERS, from `ps` alone: for a server whose socket file is gone, which nothing can be said
  /// to hold. The same rule as `pidsToSignal` except the file: this user's, parent launchd (a tmux server daemonizes; a short-lived client such as
  /// `tmux -L <socket> has-session` has whatever ran it as its parent, and is not a server), and a real look says it is `tmux -L <socket>`.
  /// nil: a row that could be it could not be read, which says nothing about whether a server is there.
  public static func pidsRunningSocket(
    ps: [ProcessRow], socket: String, uid: UInt32, inspect: (Int32) -> ProcessLook = OwnTmuxServer.look
  ) -> [Int32]? {
    guard isPlainSocketName(socket) else { return [] }
    var out: [Int32] = []
    for row in ps where row.uid == uid && row.pid > 1 && row.ppid == 1 && runsSocket(row.command, socket: socket) {
      guard let isServer = isServerOnSocket(inspect(row.pid), socket: socket) else { return nil }
      if isServer { out.append(row.pid) }
    }
    return out
  }

  /// The pids that may be signalled. Empty means: signal nothing. nil: a candidate could not be read, so nothing may be said (nothing signalled).
  public static func pidsToSignal(
    holders: [Holder], ps: [ProcessRow], socket: String, uid: UInt32, inspect: (Int32) -> ProcessLook = OwnTmuxServer.look
  ) -> [Int32]? {
    guard isPlainSocketName(socket) else { return [] }
    var out: [Int32] = []
    for h in holders where h.uid == uid && h.pid > 1 && h.command == "tmux" {
      guard let row = ps.first(where: { $0.pid == h.pid }), row.uid == uid, runsSocket(row.command, socket: socket) else { continue }
      guard let isServer = isServerOnSocket(inspect(h.pid), socket: socket) else { return nil }
      if isServer, !out.contains(h.pid) { out.append(h.pid) }
    }
    return out
  }
}
