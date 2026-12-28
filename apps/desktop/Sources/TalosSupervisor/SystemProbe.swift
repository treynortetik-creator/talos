import Foundation
import TalosDesktopCore

/// What a `talos-app post` came to. A timeout says nothing about whether the line was sent, so it is neither a success nor a
/// failure that may be retried: a retry could post it twice.
public enum PostOutcome: Equatable, Sendable { case sent, failed, unknown }

/// Everything the supervisor reads from the machine, behind a protocol so unit tests can stub it. All reads; the only
/// writes are `post` (a headless signed bridge call) and the signals in `GroupSignaller`.
public protocol SystemProbe: AnyObject, Sendable {
  func snapshot(_ pid: Int32) -> ProcessSnapshot?
  /// Every process of one process group, each as `snapshot` reads it (the repair look reads the group's environment through this, never
  /// the whole table). nil = could not be read; the default reads nothing.
  func groupSnapshots(_ pgid: Int32) -> [ProcessSnapshot]?
  func psInfo(_ pid: Int32) -> PsInfo?
  func readFile(_ path: String) -> Data?
  func modifiedAt(_ path: String) -> Double?
  func isExecutable(_ path: String) -> Bool
  /// `claude agents --json`. nil = couldn't read (not "no sessions").
  func agents(claude: String, env: [String: String]) -> [AgentEntry]?
  /// `claude --version`, the version token only.
  func cliVersion(claude: String, env: [String: String]) -> String?
  /// The login shell's environment (`/bin/zsh -lic 'env -0'`, 5 s timeout). nil when it failed.
  func loginShellEnv() -> [String: String]?
  /// `talos-app post <thread> <text>` (headless; no claude, no channel poller).
  func post(command: [String], thread: String, text: String, env: [String: String]) -> Bool
  /// `post`, with the timeout told apart. The default reads a refusal as `failed` (a probe that can't tell never says `unknown`).
  func postOutcome(command: [String], thread: String, text: String, env: [String: String]) -> PostOutcome
  /// The Mac's own signed system row (`SystemPost`): one HTTPS request to the relay. Blocking; whether it was taken (2xx). No
  /// default: a test probe must say what it does, so no test reaches a network.
  func send(_ request: URLRequest) -> PostOutcome
  /// `talos-app guards refresh` (GuardsRefresh), blocking, bounded by `GuardsRefresh.timeout`. The default runs `command`.
  func guardsRefresh(command: [String], env: [String: String]) -> RunResult
  /// Every process of this user, each as `snapshot` reads it. nil = could not be read (never "none"). The default is an empty table, for a probe that stands in for the machine; only `LiveSystem` reads it.
  func processTable() -> [ProcessSnapshot]?
  /// The panes of every tmux server this user has, on any socket (`tmux -S <socket> list-panes -a`). nil = could not be read.
  func tmuxPanes(tmux: String) -> [TmuxPane]?
  /// Signals what the card showed (`OtherTarget`): one process, the processes of a claude's own tree, or the group it leads when its leader is
  /// the claude or the old kit's launcher. Each process must still be the one that was looked at (same start time), and a group still the same
  /// group; anything else is refused. false: none signalled. The default sends nothing.
  func signalOther(_ target: OtherTarget, _ sig: Int32) -> Bool
  /// Removes a pid file that names no live process, only if it still holds what was read. Whether it is gone.
  func removeFileIfUnchanged(_ path: String, expected: Data) -> Bool
}

extension SystemProbe {
  public func groupSnapshots(_ pgid: Int32) -> [ProcessSnapshot]? { nil }

  public func guardsRefresh(command: [String], env: [String: String]) -> RunResult {
    ProcessRunner.run(command + GuardsRefresh.args, env: env, timeout: GuardsRefresh.timeout)
  }

  public func postOutcome(command: [String], thread: String, text: String, env: [String: String]) -> PostOutcome {
    post(command: command, thread: thread, text: text, env: env) ? .sent : .failed
  }

  public func processTable() -> [ProcessSnapshot]? { [] }
  public func tmuxPanes(tmux: String) -> [TmuxPane]? { [] }
  public func signalOther(_ target: OtherTarget, _ sig: Int32) -> Bool { false }
  public func removeFileIfUnchanged(_ path: String, expected: Data) -> Bool { false }
}

/// The answer of one `send`, written by URLSession's queue and read after the wait.
private final class OutcomeBox: @unchecked Sendable {
  private let lock = NSLock()
  private var v = PostOutcome.failed
  var value: PostOutcome {
    get { lock.withLock { v } }
    set { lock.withLock { v = newValue } }
  }
}

public final class LiveSystem: SystemProbe, @unchecked Sendable {
  let loginEnvOverride: (@Sendable () -> [String: String]?)?

  /// `loginEnv` replaces the login-shell read (tests use a fixed env and never run the owner's shell rc files).
  public init(loginEnv: (@Sendable () -> [String: String]?)? = nil) { self.loginEnvOverride = loginEnv }

  public func snapshot(_ pid: Int32) -> ProcessSnapshot? { ProcessInspect.snapshot(pid) }

  public func groupSnapshots(_ pgid: Int32) -> [ProcessSnapshot]? { ProcessInspect.groupPids(pgid)?.compactMap { ProcessInspect.snapshot($0) } }

  public func psInfo(_ pid: Int32) -> PsInfo? {
    guard pid > 0 else { return nil }
    var env = ProcessInfo.processInfo.environment
    env["LC_ALL"] = "C"  // lstart must not depend on the locale or the Mac's time zone (as lifecycle.ts psInfo)
    env["TZ"] = "UTC0"
    let r = ProcessRunner.run(["/bin/ps", "-p", String(pid), "-o", "lstart=,command="], env: env, timeout: 5)
    guard r.ok else { return nil }
    guard let p = PsInfo.parse(r.out) else { return nil }
    // the bridge writes `utc:<epoch ms>` into bridge.pid (#1776); text that is not a date stays as it is and matches nothing
    return PsInfo(lstart: StartToken.fromUtcLstart(p.lstart) ?? p.lstart, command: p.command)
  }

  public func readFile(_ path: String) -> Data? { FileManager.default.contents(atPath: path) }

  /// Only processes whose program name could be a claude or an interpreter are read further (arguments and folder).
  public func processTable() -> [ProcessSnapshot]? {
    ProcessInspect.sameUserProcs()?.filter { FolderAgents.mayBeClaude(comm: $0.comm) }.compactMap { ProcessInspect.snapshot($0.pid) }
  }

  /// Every socket file in the folders tmux keeps them in (`$TMUX_TMPDIR` or /tmp, then `tmux-<uid>`), each asked with its own `-S`.
  public func tmuxPanes(tmux: String) -> [TmuxPane]? {
    var roots = ["/private/tmp/tmux-\(getuid())", "/tmp/tmux-\(getuid())"]
    if let t = ProcessInfo.processInfo.environment["TMUX_TMPDIR"], !t.isEmpty { roots.insert(t + "/tmux-\(getuid())", at: 0) }
    var seen = Set<String>()
    var panes: [TmuxPane] = []
    for root in roots {
      for name in ((try? FileManager.default.contentsOfDirectory(atPath: root)) ?? []).sorted() {
        let path = root + "/" + name
        var st = stat()
        guard lstat(path, &st) == 0, (st.st_mode & S_IFMT) == S_IFSOCK, st.st_uid == getuid(),
          seen.insert(((path as NSString).resolvingSymlinksInPath)).inserted
        else { continue }
        // no -f and no environment of the owner's: only the list is asked, and a server that does not answer says nothing
        let r = ProcessRunner.run([tmux, "-S", path, "list-panes", "-a", "-F", TmuxPane.format], env: ["PATH": "/usr/bin:/bin"], timeout: 3)
        switch Self.paneListing(socket: path, status: r.status, timedOut: r.timedOut, stdout: r.out, talosServerRuns: { Self.talosServerRuns() }) {
        case .panes(let p): panes += p
        case .noServer: break
        case .unknown: return nil
        }
      }
    }
    return panes
  }

  public enum PaneListing: Equatable {
    case panes([TmuxPane])
    /// No server behind that socket.
    case noServer
    /// The server did not answer, so who runs under it is not known.
    case unknown
  }

  /// One socket's answer to `list-panes -a`. A timeout is unknown. A refusal ("no server running", exit 1) on any socket but Talos's own is a
  /// socket file with nobody behind it. On Talos's own socket (`talos`) it is only that when no server process for it runs: a busy live server
  /// refuses too, and Talos's thread sessions hide behind it.
  static func paneListing(socket: String, status: Int32, timedOut: Bool, stdout: String, talosServerRuns: () -> Bool) -> PaneListing {
    if timedOut { return .unknown }
    if status == 0 { return .panes(TmuxPane.parse(socket: socket, output: stdout)) }
    if (socket as NSString).lastPathComponent == TmuxCommands.defaultSocket { return talosServerRuns() ? .unknown : .noServer }
    return .noServer
  }

  /// Whether a tmux server process for Talos's own socket runs (the server keeps its argv while it refuses connections). Unreadable: yes.
  static func talosServerRuns() -> Bool {
    let r = ProcessRunner.run(["/bin/ps", "-u", "\(getuid())", "-o", "command="], env: ["PATH": "/usr/bin:/bin"], timeout: 5)
    guard r.ok else { return true }
    return TmuxPtyHost.listsServer(r.out, socket: TmuxCommands.defaultSocket)
  }

  public func signalOther(_ target: OtherTarget, _ sig: Int32) -> Bool {
    guard sig == SIGTERM || sig == SIGKILL, target.pid > 1 else { return false }
    func still(_ pid: Int32, _ start: Double) -> ProcessSnapshot? {
      guard pid > 1, pid != getpid(), let now = ProcessInspect.snapshot(pid), abs(now.startTime - start) <= 1 else { return nil }
      return now
    }
    switch target.mode {
    case .pid:
      return still(target.pid, target.startTime) != nil && kill(target.pid, sig) == 0
    case .group:
      guard let now = still(target.pid, target.startTime), now.pgid == target.pgid, target.pgid > 1, target.pgid != getpgrp(), target.pgid != getpid()
      else { return false }
      return killpg(target.pgid, sig) == 0
    case .tree:
      // only the processes that were shown; the claude itself must still be the one looked at, or nothing is sent
      guard still(target.pid, target.startTime) != nil else { return false }
      var any = false
      for m in target.members where still(m.pid, m.startTime) != nil { any = kill(m.pid, sig) == 0 || any }
      return any
    }
  }

  /// Moves the file aside first, reads what was moved, and deletes it only if it is what was read before; a file that changed is put back.
  public func removeFileIfUnchanged(_ path: String, expected: Data) -> Bool {
    let fm = FileManager.default
    guard fm.fileExists(atPath: path) else { return true }
    let aside = path + ".clearing-\(getpid())"
    guard (try? fm.moveItem(atPath: path, toPath: aside)) != nil else { return false }
    if fm.contents(atPath: aside) == expected { return (try? fm.removeItem(atPath: aside)) != nil }
    if fm.fileExists(atPath: path) { try? fm.removeItem(atPath: aside) } else { try? fm.moveItem(atPath: aside, toPath: path) }
    return false
  }

  public func modifiedAt(_ path: String) -> Double? {
    guard let a = try? FileManager.default.attributesOfItem(atPath: path), let d = a[.modificationDate] as? Date
    else { return nil }
    return d.timeIntervalSince1970
  }

  public func isExecutable(_ path: String) -> Bool { FileManager.default.isExecutableFile(atPath: path) }

  public func agents(claude: String, env: [String: String]) -> [AgentEntry]? {
    let r = ProcessRunner.run([claude] + AgentsList.argv, env: env, timeout: 15)
    guard r.ok else { return nil }
    return AgentsList.decode(r.stdout)
  }

  public func cliVersion(claude: String, env: [String: String]) -> String? {
    let r = ProcessRunner.run([claude, "--version"], env: env, timeout: 15)
    guard r.ok, let v = CLIVersion.parse(r.out) else { return nil }
    return v.description
  }

  public func loginShellEnv() -> [String: String]? {
    if let o = loginEnvOverride { return o() }
    let r = ProcessRunner.run(
      ["/bin/zsh", "-lic", LoginShellEnv.shellScript], env: ProcessInfo.processInfo.environment,
      timeout: LoginShellEnv.timeoutSeconds)
    return LoginShellEnv.parse(r.stdout)
  }

  public func post(command: [String], thread: String, text: String, env: [String: String]) -> Bool {
    ProcessRunner.run(command + ["post", thread, text], env: env, timeout: 60).ok
  }

  public func postOutcome(command: [String], thread: String, text: String, env: [String: String]) -> PostOutcome {
    let r = ProcessRunner.run(command + ["post", thread, text], env: env, timeout: 60)
    return r.timedOut ? .unknown : (r.ok ? .sent : .failed)
  }

  public func send(_ request: URLRequest) -> PostOutcome {
    let done = DispatchSemaphore(value: 0)
    let result = OutcomeBox()
    let session = URLSession(configuration: .ephemeral, delegate: OwnServerPin.Delegate(), delegateQueue: nil)
    defer { session.finishTasksAndInvalidate() }
    let task = session.dataTask(with: request) { _, response, error in
      if let code = (response as? HTTPURLResponse)?.statusCode {
        result.value = (200..<300).contains(code) ? .sent : .failed
      } else if (error as? URLError)?.code == .timedOut {
        result.value = .unknown
      }
      done.signal()
    }
    task.resume()
    // a hard deadline: the request's own timeout is per read, so a relay that trickles bytes could hold this thread for good
    guard done.wait(timeout: .now() + 45) == .success else {
      task.cancel()
      return .unknown
    }
    return result.value
  }
}

/// Signals process groups, and only the ones this supervisor owns. Never a pattern, never a bare pid, never our own
/// group, never pgid 0 or 1 (R-19, DESKTOP-SPEC 3 and 4.3 step 1a).
public final class GroupSignaller: @unchecked Sendable {
  private let lock = NSLock()
  /// pgid → the group leader's start time when we launched it (a recycled pgid is refused).
  private var owned: [Int32: Double] = [:]
  public private(set) var log: [(Int32, Int32)] = []
  let probe: SystemProbe

  public init(probe: SystemProbe) { self.probe = probe }

  public func own(_ pgid: Int32, leaderStart: Double) {
    lock.lock()
    owned[pgid] = leaderStart
    lock.unlock()
  }

  public func release(_ pgid: Int32) {
    lock.lock()
    owned[pgid] = nil
    lock.unlock()
  }

  /// (pgid, leader start time) for every owned group.
  public var ownedStarts: [(Int32, Double)] {
    lock.lock()
    defer { lock.unlock() }
    return owned.map { ($0.key, $0.value) }
  }

  public var ownedGroups: Set<Int32> {
    lock.lock()
    defer { lock.unlock() }
    return Set(owned.keys)
  }

  /// true when the signal was sent. Refuses a group we don't own, our own group, and a group whose leader pid now
  /// belongs to a different process (pid reuse).
  @discardableResult
  public func signal(_ pgid: Int32, _ sig: Int32) -> Bool {
    lock.lock()
    let start = owned[pgid]
    lock.unlock()
    guard let start, pgid > 1, pgid != getpgrp(), pgid != getpid() else { return false }
    if let leader = probe.snapshot(pgid), abs(leader.startTime - start) > 1 { return false }
    guard ProcessInspect.groupAlive(pgid) else { return false }
    let ok = killpg(pgid, sig) == 0
    lock.lock()
    log.append((pgid, sig))
    lock.unlock()
    return ok
  }

  public func alive(_ pgid: Int32) -> Bool { ProcessInspect.groupAlive(pgid) }

  /// The group's LEADER is still the process we recorded: it has a process-table row (or `kill(pid, 0)` does not say ESRCH) and, when its start
  /// time was recorded, the same one. A dead leader with a child that survives (one that ignores SIGHUP) is gone: the leftover is the
  /// clean-up's business, not a reason to call the agent alive.
  public func leaderAlive(_ pgid: Int32) -> Bool {
    guard let snap = probe.snapshot(pgid) else { return ProcessInspect.alive(pgid) }
    lock.lock()
    let start = owned[pgid]
    lock.unlock()
    guard let start else { return true }
    return abs(snap.startTime - start) <= 1
  }
}
