import Foundation
import TalosDesktopCore

/// The downloads and installs setup starts (Claude's installer, Talos's code, its packages). They end with Talos: one that went on alone
/// would write into the same files as the one the reopened Talos starts. Each is the leader of its own process group, and a note beside
/// the setup's files says its pid and its start time, and the same of the Talos that waits for it. After a crash the next start ends what
/// is still there; both must match, so a process of the person's own is never touched, whatever it is called.
public final class SetupChildren: @unchecked Sendable {
  public static let shared = SetupChildren()

  struct Child: Equatable { var pid: Int32; var start: Int64 }
  static let prefix = ".talos-child-"

  private let lock = NSLock()
  private var running: [Child] = []
  private var starting = 0
  private var closing = false
  private var folder: String?

  init(folder: String? = nil) { self.folder = folder }

  /// Where the notes go. Without a folder nothing is written, and a crash leaves no trace to find.
  public func keepNotes(in folder: String) { lock.withLock { self.folder = folder } }

  /// `ProcessRunner.run` in a group of its own, for a child that ends with Talos. Refused once Talos quits.
  func run(
    _ argv: [String], env: [String: String], cwd: String? = nil, timeout: Double, everySecond: () -> Bool = { true }
  ) -> RunResult {
    guard begin() else { return RunResult(status: 127, stdout: Data(), stderr: Data("Talos is quitting".utf8), timedOut: false) }
    let box = Started(self)
    let r = ProcessRunner.run(
      argv, env: env, cwd: cwd, timeout: timeout, started: { box.began($0) }, exited: { box.ended() }, killGroup: true, everySecond: everySecond)
    box.ended()
    return r
  }

  /// `PtyRunner.run`, the same way.
  public func runPty(_ argv: [String], env: [String: String], timeout: Double) -> PtyRunner.Outcome {
    guard begin() else { return .couldNotRun("Talos is quitting") }
    let box = Started(self)
    let r = PtyRunner.run(argv, env: env, timeout: timeout, started: { box.began($0) }, exited: { box.ended() })
    box.ended()
    return r
  }

  /// Talos quits: every child ends, with all it started, and none starts any more. Waits a second for them, then ends them hard.
  public func endAll(within limit: Double = 1) {
    let until = Date().addingTimeInterval(limit)
    lock.withLock { closing = true }
    while lock.withLock({ starting }) > 0, Date() < until { usleep(5_000) }
    Self.end(lock.withLock { running }, until: until)
    for c in lock.withLock({ running }) { unlink(note(c.pid)) }
  }

  /// Ends what a Talos that is gone left running. A note of a Talos that still runs is left alone, and so is its child.
  func endLeftovers() {
    guard let folder = lock.withLock({ folder }) else { return }
    for name in (try? FileManager.default.contentsOfDirectory(atPath: folder)) ?? [] where name.hasPrefix(Self.prefix) {
      let path = folder + "/" + name
      var st = stat()
      guard lstat(path, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG, st.st_size < 200, let text = try? String(contentsOfFile: path, encoding: .utf8) else { continue }
      let n = text.split(whereSeparator: \.isWhitespace).compactMap { Int64($0) }
      if n.count == 4, let app = Int32(exactly: n[2]), CutTurnProcs.start(app) == n[3] { continue }
      if n.count == 4, let pid = Int32(exactly: n[0]) { Self.end([Child(pid: pid, start: n[1])], until: Date().addingTimeInterval(1)) }
      unlink(path)
    }
  }

  // MARK: pieces

  private func begin() -> Bool {
    guard lock.withLock({ () -> Bool in
      if closing { return false }
      starting += 1
      return true
    }) else { return false }
    endLeftovers()
    return true
  }

  private func note(_ pid: Int32) -> String { (folder ?? "/nonexistent") + "/" + Self.prefix + String(pid) }

  private func started(_ pid: Int32) -> Child {
    let c = Child(pid: pid, start: CutTurnProcs.start(pid) ?? 0)
    let late = lock.withLock { () -> Bool in
      starting -= 1
      running.append(c)
      guard !closing, let folder, c.start != 0 else { return closing }
      try? FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      let me = getpid()
      let text = "\(pid) \(c.start) \(me) \(CutTurnProcs.start(me) ?? 0)\n"
      FileManager.default.createFile(atPath: note(pid), contents: Data(text.utf8), attributes: [.posixPermissions: 0o600])
      return false
    }
    if late { Self.end([c], until: Date()) }
    return c
  }

  private func gone(_ c: Child?) {
    lock.withLock {
      guard let c else { return starting -= 1 }  // it never ran
      running.removeAll { $0 == c }
      if folder != nil { unlink(note(c.pid)) }
    }
  }

  /// SIGTERM to each group, SIGKILL to what is left at `until`. The leader has to be the very process that was started.
  private static func end(_ children: [Child], until: Date) {
    let ours = children.filter { $0.pid > 1 && $0.start != 0 && CutTurnProcs.start($0.pid) == $0.start && getpgid($0.pid) == $0.pid }
    for c in ours { killpg(c.pid, SIGTERM) }
    func left() -> [Child] { ours.filter { ProcessInspect.groupAlive($0.pid) } }
    while !left().isEmpty, Date() < until { usleep(20_000) }
    for c in left() { killpg(c.pid, SIGKILL) }
  }

  /// One run: the pid it got, if it got one, and its end, counted once.
  private final class Started: @unchecked Sendable {
    let all: SetupChildren
    var child: Child?
    var over = false
    init(_ all: SetupChildren) { self.all = all }
    func began(_ pid: Int32) { child = all.started(pid) }
    func ended() {
      if over { return }
      over = true
      all.gone(child)
    }
  }
}
