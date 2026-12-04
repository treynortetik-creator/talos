import Foundation

/// Which process may be signalled when the owner asks Talos to reset its background window: THIS user's own `tmux -L <socket>` server, and
/// nothing else. A pure decision over what `lsof` and `ps` printed, so every refusal is tested without a process:
/// - the process must HOLD the socket file `<tmp>/tmux-<uid>/<socket>` (what `lsof -U` on that one path lists), never be found by a name;
/// - it must be this user's (lsof's uid and ps's uid both equal ours);
/// - it must be `tmux` and its own argv must name `-L <socket>`, so a server on another socket, another program that happens to hold the
///   path, or a row nobody could read is never touched.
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
    public var uid: UInt32
    public var command: String
    public init(pid: Int32, uid: UInt32, command: String) {
      self.pid = pid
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

  /// `ps -axo pid=,uid=,command=`.
  public static func parsePs(_ out: String) -> [ProcessRow] {
    out.split(separator: "\n").compactMap { line in
      let parts = line.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: true)
      guard parts.count == 3, let pid = Int32(parts[0]), let uid = UInt32(parts[1]) else { return nil }
      return ProcessRow(pid: pid, uid: uid, command: String(parts[2]))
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

  /// The pids of this user's own `tmux -L <socket>` processes, from `ps` alone: for a server whose socket file is gone, which nothing can be said
  /// to hold. The same rule as `pidsToSignal` except the file: this user's, and tmux with `-L <socket>` in its own argv.
  public static func pidsRunningSocket(ps: [ProcessRow], socket: String, uid: UInt32) -> [Int32] {
    guard isPlainSocketName(socket) else { return [] }
    return ps.filter { $0.uid == uid && $0.pid > 1 && runsSocket($0.command, socket: socket) }.map(\.pid)
  }

  /// The pids that may be signalled. Empty means: signal nothing.
  public static func pidsToSignal(holders: [Holder], ps: [ProcessRow], socket: String, uid: UInt32) -> [Int32] {
    guard isPlainSocketName(socket) else { return [] }
    var out: [Int32] = []
    for h in holders where h.uid == uid && h.pid > 1 && h.command == "tmux" {
      guard let row = ps.first(where: { $0.pid == h.pid }), row.uid == uid, runsSocket(row.command, socket: socket) else { continue }
      if !out.contains(h.pid) { out.append(h.pid) }
    }
    return out
  }
}
