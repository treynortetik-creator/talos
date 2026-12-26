import Foundation
import TalosDesktopCore

/// Option C: the pieces of `WorkerManager` that don't touch its loop: Resume from the Terminals window, the preamble a worker is
/// started with, and the `--mcp-config` for a folder outside the agent folder. Split out to keep each file under the size limit.
extension WorkerManager {
  public enum ResumeRequest: Equatable, Sendable {
    /// The wake is written; the loop starts the session on its next tick.
    case asked
    /// A wake that starts the session is already waiting.
    case alreadyPending
    /// A park is waiting: asking now would be swallowed by it. Try again in a moment.
    case parkPending
    case failed
  }

  /// "Resume" in the Terminals window: asks the loop to start this thread's session, the way main's bridge does (a wake file).
  /// A wake already waiting is never replaced; one that starts the session stands for this ask, a park does not.
  @discardableResult
  public func requestResume(_ id: String) -> ResumeRequest {
    guard WorkerSpec.isThreadId(id) else { return .failed }
    let d = dir(id)
    let wake = WakeFile(thread_id: id, message_ids: [], at: ISOTime.string(now()), reason: "control", action: "resume")
    guard (try? FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true)) != nil,
      let data = try? JSONEncoder().encode(wake)
    else { return .failed }
    let tmp = d + "/.wake.\(getpid()).\(UInt32.random(in: 0...UInt32.max))"
    guard (try? AtomicFile.write(data, to: tmp, mode: 0o600)) != nil else { return .failed }
    defer { unlink(tmp) }
    // link, not rename: a wake the hub wrote a moment ago is never replaced
    if link(tmp, d + "/wake") == 0 { return .asked }
    guard errno == EEXIST else { return .failed }
    // what is waiting there: only a park (and what can't be read) fails to start the session
    guard let pending = FileManager.default.contents(atPath: d + "/wake").flatMap(WakeFile.decode) else { return .parkPending }
    return pending.action == "park" ? .parkPending : .alreadyPending
  }

  /// `folder`: the session's folder (nil: the agent folder). When it is a folder of its own the default text names the state file by its
  /// absolute path: the one the start seeds under the agent folder, for a lead its own BOARD.md, for another thread in a lead's folder <folder>/.talos-threads/<id>.state.md (ThreadStateSeed.stateHome decides).
  /// The text for a thread in the agent folder is unchanged (the bridge's swift-parity test reads this literal).
  func preamble(_ id: String, folder: String? = nil, memory: Bool = true, project: ProjectStart.Settings? = nil, locked: Bool = false) -> String {
    let path = options.agentDir + "/threads/\(id)/WORKER.md"
    var own: String?
    if let d = FileManager.default.contents(atPath: path), let s = String(data: d, encoding: .utf8),
      !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    {
      own = String(s.prefix(8000))
    }
    // a project: its own opening text, and the thread's WORKER.md after it
    if let project {
      let file = ThreadStateSeed.stateHome(cwd: folder ?? options.agentDir, agentDir: options.agentDir, threadId: id, project: true).file
      return [ProjectStart.opening(id, stateFile: file, agentDir: options.agentDir, project, locked: locked && !project.agentFolder), own].compactMap { $0 }.joined(separator: "\n\n")
    }
    if let own { return own }
    if !memory { return "You are the session for the Talos thread \"\(id)\".\nNo git commands in the agent folder." }
    let text = defaultPreamble(id)
    guard let folder, ThreadStateSeed.isOwnFolder(folder, agentDir: options.agentDir) else { return text }
    let file = ThreadStateSeed.stateHome(cwd: folder, agentDir: options.agentDir, threadId: id).file
    return text.replacingOccurrences(of: "Keep threads/\(id).state.md current", with: "Keep \(file) current")
  }

  /// The default text (the bridge's swift-parity test reads this literal): the state file by its path inside the agent folder.
  private func defaultPreamble(_ id: String) -> String {
    return """
      You are the session for the Talos thread "\(id)".
      Keep threads/\(id).state.md current (under 8,000 characters) and read it first after a restart.
      No git commands in the agent folder.
      """
  }

  /// A start with no MCP list removes the file an earlier start with a list wrote (`workers/<id>/mcp/mcp.json`): it holds the listed
  /// servers' credentials, and nothing reads it any more. Only that file: `workers/<id>/mcp.json` (`mcpConfig` below, the `talos-app`
  /// entry for a thread outside the agent folder) is another file and is never touched here. Never through a link: one at the worker's
  /// folder or at `mcp/` is left alone and said in the log. nil when the file is gone (or was never there), else why the start stops.
  func removeListConfig(_ id: String, quiet: Bool = false) -> String? {
    let file = WorkerMcp.configPath(talosHome: options.talosHome, threadId: id)
    let folder = (file as NSString).deletingLastPathComponent
    for p in [dir(id), folder] {
      var st = stat()
      if lstat(p, &st) == 0, st.st_mode & S_IFMT == S_IFLNK {
        if !quiet { audit("worker_mcp_config_kept thread=\(id) reason=link_in_the_way") }
        return nil  // the path is not ours: nothing of ours is behind it
      }
    }
    if unlink(file) == 0 {
      audit("worker_mcp_config_removed thread=\(id)")
      return nil
    }
    if errno == ENOENT || errno == ENOTDIR { return nil }
    if !quiet { audit("worker_mcp_config_not_removed thread=\(id) errno=\(errno)") }
    return "the old MCP config of this thread (it holds server credentials) could not be removed: \(file)"
  }

  /// `--mcp-config` for a folder outside the agent folder: the agent folder's `talos-app` server entry, nothing else, and
  /// nothing in its env a worker must never have.
  func mcpConfig(_ id: String, cwd: String) -> String? {
    guard let made = talosOnlyMcp(id, cwd: cwd), (try? AtomicFile.write(made.bytes, to: made.path, mode: 0o600)) != nil else { return nil }
    return made.path
  }
}
