import Foundation

/// One pane of a tmux server, read from `tmux -S <socket> list-panes -a`.
public struct TmuxPane: Equatable, Sendable {
  public var socket: String
  public var session: String
  public var panePid: Int32
  public var cwd: String
  public init(socket: String, session: String, panePid: Int32, cwd: String) {
    (self.socket, self.session, self.panePid, self.cwd) = (socket, session, panePid, cwd)
  }

  /// The format `list-panes -a -F` is asked for: fields split by a tab, since a session name or a path may hold anything else.
  public static let format = "#{pane_pid}\t#{session_name}\t#{pane_current_path}"

  public static func parse(socket: String, output: String) -> [TmuxPane] {
    output.split(whereSeparator: \.isNewline).compactMap { line in
      let f = line.split(separator: "\t", maxSplits: 2, omittingEmptySubsequences: false).map(String.init)
      guard f.count == 3, let pid = Int32(f[0]), pid > 1 else { return nil }
      return TmuxPane(socket: socket, session: f[1], panePid: pid, cwd: f[2])
    }
  }
}

/// What Stop may signal for one other agent: shown on the card, and signalled only while each process is still the one that was looked at
/// (same start time). Never found again by a second look.
public struct OtherTarget: Equatable, Sendable {
  public enum Mode: Equatable, Sendable {
    /// The whole process group `pgid`: only when its leader is the claude itself or a known old-kit launcher.
    case group
    /// Exactly the processes in `members` (the claude and what it started), never the group around them.
    case tree
    /// One process.
    case pid
  }
  public struct Member: Equatable, Sendable {
    public var pid: Int32
    public var startTime: Double
    public init(pid: Int32, startTime: Double) { (self.pid, self.startTime) = (pid, startTime) }
  }
  public var pid: Int32
  public var pgid: Int32
  public var startTime: Double
  public var mode: Mode
  public var members: [Member]
  public init(pid: Int32, pgid: Int32, startTime: Double, mode: Mode, members: [Member] = []) {
    (self.pid, self.pgid, self.startTime, self.mode, self.members) = (pid, pgid, startTime, mode, members)
  }
}

/// A live, interactive claude whose working folder is the agent folder.
public struct FolderAgent: Equatable, Sendable {
  public var pid: Int32
  public var pgid: Int32
  public var cwd: String
  /// The tmux server's socket (its file name) and session the claude runs in, when a pane of one holds it.
  public var tmuxSocket: String?
  public var tmuxSession: String?
  /// A sign that this is an old kit's agent and not the owner's own Claude: its launcher above it, the old kit's channels, or a pane of
  /// someone else's terminal server. Only with one is Stop offered.
  public var oldKitSign: Bool
  /// What Stop would signal.
  public var stop: OtherTarget?
  public init(
    pid: Int32, pgid: Int32, cwd: String, tmuxSocket: String? = nil, tmuxSession: String? = nil, oldKitSign: Bool = true, stop: OtherTarget? = nil
  ) {
    (self.pid, self.pgid, self.cwd, self.tmuxSocket, self.tmuxSession, self.oldKitSign, self.stop) =
      (pid, pgid, cwd, tmuxSocket, tmuxSession, oldKitSign, stop)
  }

  /// "a background window named “x”": where it runs, in words the owner can find.
  public var runsIn: String? {
    guard let s = tmuxSession else { return nil }
    return "a background window named \u{201C}\(s)\u{201D}"
  }
}

/// Two agents in one folder (the old kit's tmux on the default socket with claude running in the agent folder, beside the app's own): found by
/// looking at every process of this user, never by a name or a socket. Pure over a process table and a list of panes. When unsure, a claude is
/// left out: nothing here may end Talos's own thread sessions, a scheduled job, an SDK or Desktop session, or the owner's own work.
public enum FolderAgents {
  static let interpreters: Set<String> = ["node", "bun", "bash", "sh", "zsh", "python3", "env"]

  static func base(_ p: String) -> String { (p as NSString).lastPathComponent }

  /// Whether argv is a claude: its program, or, behind an interpreter or a script's `#!` line, the first thing it runs.
  public static func isClaude(_ argv: [String]) -> Bool {
    guard let first = argv.first else { return false }
    if base(first) == "claude" { return true }
    return interpreters.contains(base(first)) && argv.dropFirst().first.map { base($0) == "claude" } == true
  }

  /// Whether a claude takes the owner's keys: a controlling terminal (`requireTerminal`), and none of the ways a program runs one: `-p` /
  /// `--print` (a scheduled job, a script), `--input-format` / `--output-format stream-json` and `--sdk-url` (the Agent SDK, Claude
  /// Desktop's Code session), or an entry point in its environment that is not the terminal (`CLAUDE_CODE_ENTRYPOINT`).
  public static func isInteractive(_ s: ProcessSnapshot, requireTerminal: Bool = true) -> Bool {
    if requireTerminal && !s.hasTerminal { return false }
    if let e = s.env["CLAUDE_CODE_ENTRYPOINT"], e != "cli" { return false }
    let argv = s.argv
    if argv.contains(where: { $0 == "-p" || $0 == "--print" || $0.hasPrefix("--print=") || $0 == "--sdk-url" || $0.hasPrefix("--sdk-url=") }) { return false }
    for (i, a) in argv.enumerated() {
      for flag in ["--input-format", "--output-format"] {
        if a == flag, argv.indices.contains(i + 1), argv[i + 1] == "stream-json" { return false }
        if a == "\(flag)=stream-json" { return false }
      }
    }
    return true
  }

  /// A process the table read can skip before its arguments are read: the program's own name (the kernel's 16 characters) is claude, a
  /// version number (the native install runs `versions/2.1.x`), or an interpreter.
  public static func mayBeClaude(comm: String) -> Bool {
    if comm == "claude" || interpreters.contains(comm) { return true }
    return comm.first.map { $0.isNumber } == true && comm.contains(".")
  }

  /// Whether `path` is `folder` or inside it. Both are real paths.
  public static func isInside(_ path: String, _ folder: String) -> Bool {
    let f = folder.count > 1 && folder.hasSuffix("/") ? String(folder.dropLast()) : folder
    return path == f || path.hasPrefix(f + "/")
  }

  static func same(_ a: String, _ b: String) -> Bool {
    func n(_ p: String) -> String { p.count > 1 && p.hasSuffix("/") ? String(p.dropLast()) : p }
    return n(a) == n(b)
  }

  /// The old kit's own launchers: bun running the old kit's `apps/bridge/src/cli.ts … start` (that file under a clone Talos knows, `kitRoots`, or
  /// a `talos-src` / `talos-app` tree), or a shell running the agent folder's own `start-talos.sh`. Any other bun with a `cli.ts`, or another
  /// folder's script of that name, is not it.
  public static func isKnownLauncher(_ argv: [String], agentDir: String, kitRoots: [String]) -> Bool {
    guard let first = argv.first else { return false }
    let prog = base(first)
    if prog == "bun" {
      guard argv.contains("start") else { return false }
      return argv.contains { a in
        guard a.hasSuffix("/apps/bridge/src/cli.ts") else { return false }
        return kitRoots.contains { isInside(a, $0) } || a.contains("/talos-src/") || a.contains("/talos-app/")
      }
    }
    if ["bash", "sh", "zsh"].contains(prog) {
      return argv.dropFirst().contains { $0.hasSuffix("/start-talos.sh") && same((($0 as NSString).deletingLastPathComponent), agentDir) }
    }
    return false
  }

  /// The channels an old kit's agent held: `--channels` or the development-channels flag naming the talos-app server or Telegram.
  public static func holdsOldKitChannels(_ argv: [String]) -> Bool {
    func old(_ v: String) -> Bool { v.contains("server:talos-app") || v.lowercased().contains("telegram") }
    for (i, a) in argv.enumerated() {
      for flag in ["--channels", "--dangerously-load-development-channels"] {
        if a == flag, argv.indices.contains(i + 1), old(argv[i + 1]) { return true }
        if a.hasPrefix(flag + "="), old(String(a.dropFirst(flag.count + 1))) { return true }
      }
    }
    return false
  }

  /// The socket a process's `TMUX` variable points at (`<socket path>,<server pid>,<session>`), by file name.
  static func tmuxSocketName(env: [String: String]) -> String? {
    guard let t = env["TMUX"], !t.isEmpty else { return nil }
    return base(String(t.prefix { $0 != "," }))
  }

  /// The interactive claudes of `table` whose folder IS `agentDir` (a real path, not a folder inside it) and that are not Talos's own or
  /// anyone's job: not in `ourPgids`, not under the app itself (`selfPids`), not under a pane of Talos's own terminal socket and not running
  /// with `TMUX` pointing at it (`talosSocket`: its thread sessions run in the agent folder, and the environment is there even when tmux does
  /// not answer). Each carries whether an old kit's sign is on it (`oldKitSign`).
  public static func find(
    agentDir: String, table: [ProcessSnapshot], panes: [TmuxPane], ourPgids: Set<Int32>, selfPids: Set<Int32>,
    talosSocket: String = TmuxCommands.defaultSocket, kitRoots: [String] = [], requireTerminal: Bool = true
  ) -> [FolderAgent] {
    let byPid = Dictionary(table.map { ($0.pid, $0) }, uniquingKeysWith: { a, _ in a })
    func ancestors(_ s: ProcessSnapshot) -> [Int32] {
      var out: [Int32] = [s.pid]
      var cur = s
      while out.count < 64, cur.ppid > 1 {
        out.append(cur.ppid)  // the parent counts even when it is not in the table (the app itself is not a claude or an interpreter)
        guard let up = byPid[cur.ppid] else { break }
        cur = up
      }
      return out
    }
    var found: [FolderAgent] = []
    var seen = Set<Int32>()
    for s in table.sorted(by: { $0.pid < $1.pid }) where isClaude(s.argv) && isInteractive(s, requireTerminal: requireTerminal) {
      guard !selfPids.contains(s.pid), !ourPgids.contains(s.pgid), !seen.contains(s.pgid), let cwd = s.cwd else { continue }
      let chain = ancestors(s)
      if chain.contains(where: selfPids.contains) { continue }
      if chain.contains(where: { byPid[$0].flatMap { tmuxSocketName(env: $0.env) } == talosSocket }) { continue }
      let pane = panes.first { chain.contains($0.panePid) }
      if let pane, base(pane.socket) == talosSocket { continue }
      guard same(cwd, agentDir) else { continue }
      seen.insert(s.pgid)
      // the group only when its leader is the claude or the old kit's launcher; otherwise the claude and what it started
      let leader = byPid[s.pgid]
      let launcherAbove = chain.contains { byPid[$0].map { isKnownLauncher($0.argv, agentDir: agentDir, kitRoots: kitRoots) } == true }
      let groupOK = s.pgid == s.pid || leader.map { isClaude($0.argv) || isKnownLauncher($0.argv, agentDir: agentDir, kitRoots: kitRoots) } == true
      let sign = launcherAbove || holdsOldKitChannels(s.argv) || pane != nil
      let members = descendants(of: s.pid, in: table) + [s]
      let stop = OtherTarget(
        pid: s.pid, pgid: s.pgid, startTime: s.startTime, mode: groupOK ? .group : .tree,
        members: members.map { OtherTarget.Member(pid: $0.pid, startTime: $0.startTime) })
      found.append(
        FolderAgent(pid: s.pid, pgid: s.pgid, cwd: cwd, tmuxSocket: pane.map { base($0.socket) }, tmuxSession: pane?.session, oldKitSign: sign, stop: stop))
    }
    return found
  }

  /// Everything started by `pid`, found through parent links in the table.
  static func descendants(of pid: Int32, in table: [ProcessSnapshot]) -> [ProcessSnapshot] {
    var out: [ProcessSnapshot] = []
    var frontier: Set<Int32> = [pid]
    var rounds = 0
    while !frontier.isEmpty, rounds < 16 {
      let next = table.filter { frontier.contains($0.ppid) && $0.pid != pid && !out.contains($0) }
      out += next
      frontier = Set(next.map(\.pid))
      rounds += 1
    }
    return out
  }
}

/// What a read of a launch marker said. tmux that did not answer says nothing: never "absent".
public enum MarkerRead: Equatable, Sendable {
  case set(String)
  /// tmux answered: there is no such option.
  case absent
  /// A timeout, a refused socket, a vanished session or any other answer: not known.
  case unknown
}

/// A tmux session Talos found at its own socket and would not attach to: it did not start it for this folder.
public enum AttachOwnership {
  public enum Verdict: Equatable, Sendable {
    case ours
    /// No launch marker: Talos never started it.
    case noMarker
    /// It runs in another folder.
    case otherFolder(String)
    /// The marker could not be read: neither ours nor not (the attach waits for tmux like any unanswered look).
    case unknown
  }

  /// nil pane folder (could not be read) is no proof, so it alone never refuses.
  public static func verdict(marker: MarkerRead, paneCwd: String?, agentDir: String) -> Verdict {
    switch marker {
    case .unknown: return .unknown
    case .absent: return .noMarker
    case .set:
      if let cwd = paneCwd, !FolderAgents.isInside(cwd, agentDir) { return .otherFolder(cwd) }
      return .ours
    }
  }

  /// What tmux's `show-options -v @x` answered: an unset option is `invalid option: @x` (exit 1); everything else that is not a value is unknown.
  public static func read(status: Int32, timedOut: Bool, stdout: String, stderr: String) -> MarkerRead {
    if timedOut { return .unknown }
    if status == 0 {
      let v = stdout.trimmingCharacters(in: .whitespacesAndNewlines)
      return v.isEmpty ? .absent : .set(v)
    }
    return stderr.contains("invalid option") ? .absent : .unknown
  }
}
