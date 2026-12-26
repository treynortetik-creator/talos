import Foundation

/// A thread's live state file (`<agentDir>/threads/<id>.state.md`), seeded at each start so the session finds the sections it keeps
/// current (the kit's thread-state.py hook puts it back in front of the session at every boundary). Never overwritten, never written
/// through a link; a failure is reported by the caller and never stops the start. The Linux twin is thread-state-seed.ts (same
/// template, same checks; swift-parity.test.ts compares the two).
public enum ThreadStateSeed {
  public enum Outcome: Equatable, Sendable {
    case created
    case exists
    case problem(String)
  }

  /// The state file's path for a thread (the id is a validated thread id: no separator can be in it).
  public static func path(agentDir: String, id: String, dir: String = "threads") -> String { agentDir + "/\(dir)/\(id).state.md" }

  /// The marker `lead init` writes in a lead's folder (the bridge's LEAD_MARKER).
  static let leadMarker = ".talos-lead"

  /// True when `cwd` is a folder of the thread's own: not the agent folder (the same folder by real path and case).
  public static func isOwnFolder(_ cwd: String, agentDir: String) -> Bool { WorkerSpec.folderKey(cwd) != WorkerSpec.folderKey(agentDir) }

  /// Where a thread keeps its live state, by the folder it runs in (the bridge's `stateHome`, thread-state-seed.ts):
  ///  - `lead`: the folder holds a marker that NAMES this thread (outside the agent folder). Its fence denies Edit under the agent folder,
  ///    where `threads/<id>.state.md` lives, and a deny beats an allow, so its state is the `BOARD.md` it keeps in its own folder:
  ///    named in its preamble, put back at every boundary by the state hook, and not seeded;
  ///  - `shared`: another thread in a lead's folder (a marker there that names someone else, or nobody legible) is under the same fence,
  ///    so its file is `<folder>/.talos-threads/<id>.state.md`, inside the folder the fence leaves open. Never the lead's BOARD.md;
  ///    A project (`project`) keeps its file there too, in its own folder, with or without a marker;
  ///  - `agent`: any other thread: `<agent>/threads/<id>.state.md`.
  /// A thread is a lead only when the marker names it. The marker must be a regular file (opened O_NOFOLLOW, never blocking, checked
  /// with fstat and read from that descriptor, at most `markerCap` bytes), valid UTF-8 JSON with a top-level string `thread` that is
  /// byte-equal to the id; anything else names nobody. A marker (a link, a FIFO or a folder is none) in or under the agent folder, as
  /// the path is written and as it really is (a link, a `..`, a case variant), is no lead marker, and neither is one in a folder or an
  /// agent folder that does not resolve. The preamble, the seed, the hook's environment, the rules and the validator all ask this one
  /// decision with the session's `cwd`. Paths are the folder written as a normalised path, as the bridge's `join` writes them.
  public struct StateHome: Equatable, Sendable {
    public enum Kind: Equatable, Sendable { case lead, shared, agent }
    public let kind: Kind
    /// The state file (the lead's BOARD.md, the shared folder's `.talos-threads/<id>.state.md`, or the agent folder's own).
    public let file: String
    /// The folder the file's folder is in, and that folder's name (`threads` or `.talos-threads`); nil for a lead (no state-file rules).
    public let rules: (root: String, dir: String)?
    /// What the state hook is told in TALOS_APP_THREAD_BOARD: nil for a thread whose file is in the agent folder.
    public var hookFile: String? { kind == .agent ? nil : file }
    public static func == (a: StateHome, b: StateHome) -> Bool {
      a.kind == b.kind && a.file == b.file && a.rules?.root == b.rules?.root && a.rules?.dir == b.rules?.dir
    }
  }

  /// Where a sub-thread in a lead's folder keeps its state file.
  static let sharedStateDir = ".talos-threads"

  public static func stateHome(cwd: String, agentDir: String, threadId: String, project: Bool = false) -> StateHome {
    let plain = StateHome(kind: .agent, file: path(agentDir: agentDir, id: threadId), rules: (agentDir, "threads"))
    let folder = normalized(cwd)
    guard isOwnFolder(cwd, agentDir: agentDir), !isInside(folder, agentDir: agentDir), !isInside(cwd, agentDir: agentDir),
      real(folder) != nil, real(agentDir) != nil
    else { return plain }
    let marker = readMarker(folder + "/" + leadMarker)
    guard project || marker != nil else { return plain }
    if let named = marker ?? nil, Array(named.utf8) == Array(threadId.utf8) {
      return StateHome(kind: .lead, file: folder + "/BOARD.md", rules: nil)
    }
    return StateHome(kind: .shared, file: path(agentDir: folder, id: threadId, dir: sharedStateDir), rules: (folder, sharedStateDir))
  }

  /// A lead's own continuity file (its BOARD.md), or nil for any other thread.
  public static func leadBoard(cwd: String, agentDir: String, threadId: String) -> String? {
    let h = stateHome(cwd: cwd, agentDir: agentDir, threadId: threadId)
    return h.kind == .lead ? h.file : nil
  }

  /// The most of a marker that is read (a real one is a few hundred bytes); a larger file names nobody.
  static let markerCap = 4096

  /// nil when there is no marker (nothing opens with O_NOFOLLOW, or it is not a regular file); else the thread it names, itself nil
  /// when it names none (too big, not UTF-8, not JSON, no top-level string `thread`, unreadable).
  static func readMarker(_ path: String) -> String?? {
    let fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard fd >= 0 else { return nil }
    defer { close(fd) }
    var st = stat()
    guard fstat(fd, &st) == 0, st.st_mode & S_IFMT == S_IFREG else { return nil }
    guard st.st_size <= markerCap else { return .some(nil) }
    var data = Data()
    var buf = [UInt8](repeating: 0, count: markerCap + 1)
    while data.count <= markerCap {
      let n = read(fd, &buf, buf.count - data.count)
      if n < 0 { return .some(nil) }
      if n == 0 { break }
      data.append(contentsOf: buf[0..<n])
    }
    guard data.count <= markerCap, String(data: data, encoding: .utf8) != nil,
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let named = object["thread"] as? String
    else { return .some(nil) }
    return .some(named)
  }

  /// `path` is the agent folder or a folder in it, by real path and without regard to case.
  static func isInside(_ path: String, agentDir: String) -> Bool {
    let (p, a) = (WorkerSpec.folderKey(path), WorkerSpec.folderKey(agentDir))
    return p == a || p.hasPrefix(a + "/")
  }

  /// An absolute path without `.`, `..`, empty parts or a trailing slash, written out as it is (no link is followed).
  static func normalized(_ path: String) -> String {
    var parts: [Substring] = []
    for part in path.split(separator: "/", omittingEmptySubsequences: true) {
      if part == "." { continue }
      if part == ".." { _ = parts.popLast(); continue }
      parts.append(part)
    }
    return "/" + parts.joined(separator: "/")
  }

  /// The seed text: `name` is the thread's display name (its id when it has none), flattened to one short line.
  public static func template(id: String, name: String?) -> String {
    // a name is config text and lands in a heading: control characters become spaces, runs of space one, at most 80 characters
    let flat = String(String.UnicodeScalarView((name ?? "").unicodeScalars.map { $0.value < 0x20 || $0.value == 0x7f ? " " : $0 }))
    let words = flat.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    let label = String(words.prefix(80))
    let shown = label.isEmpty ? id : label
    return """
      # \(shown) live state (thread \(id))
      READ FIRST after any restart or compaction. Rule: update THIS file the same turn anything here changes (an owner ask, a
      decision, a landing, a hold). Keep it under 8,000 characters; history goes in the thread or a log, not here.

      ## Owner asks open (newest first, dated)
      ## Waiting on the owner
      ## In flight
      ## CI (optional: leave empty if this thread does no builds)
      ## Rules learned

      """
  }

  private static func real(_ p: String) -> String? {
    guard let r = realpath(p, nil) else { return nil }
    defer { free(r) }
    return String(cString: r)
  }

  /// Makes the file when it is missing (`sub`: the folder it is in, `threads` under the agent folder, or `.talos-threads` under a lead's
  /// shared folder, where `agentDir` is that folder): the folder 0700 if absent (refused when it is a link or not a folder), the file opened with
  /// O_CREAT|O_EXCL|O_NOFOLLOW (never overwrites, never follows a link), 0600. `dry` checks the same and writes nothing.
  public static func seed(agentDir: String, id: String, name: String?, dry: Bool = false, sub: String = "threads") -> Outcome {
    let dir = agentDir + "/" + sub
    let file = path(agentDir: agentDir, id: id, dir: sub)
    var st = stat()
    let dirThere = lstat(dir, &st) == 0
    if !dirThere, errno != ENOENT { return .problem("\(file) could not be made: \(String(cString: strerror(errno)))") }
    if dirThere, st.st_mode & S_IFMT != S_IFDIR { return .problem("\(dir) is not a plain folder") }
    var fst = stat()
    if lstat(file, &fst) == 0 {
      if fst.st_mode & S_IFMT == S_IFLNK { return .problem("\(file) is a link") }
      // a folder (or anything else) there is not a state file: the session's rules deny what is under it, and it would not be read
      if fst.st_mode & S_IFMT != S_IFREG { return .problem("\(file) is not a regular file") }
      return .exists
    }
    if errno != ENOENT { return .problem("\(file) could not be made: \(String(cString: strerror(errno)))") }
    if dry { return .created }
    if !dirThere, mkdir(dir, 0o700) != 0, errno != EEXIST {
      return .problem("\(file) could not be made: \(String(cString: strerror(errno)))")
    }
    let fd = open(file, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard fd >= 0 else {
      // EEXIST: another start made it first (or a link appeared): nothing is overwritten
      if errno == EEXIST { return .exists }
      return .problem("\(file) could not be made: \(String(cString: strerror(errno)))")
    }
    defer { close(fd) }
    // threads/ could have been swapped for a link between the check above and the open: the file must really be in the agent
    // folder's own threads/, else what was made is removed
    var made = stat()
    var now = stat()
    var fine = fstat(fd, &made) == 0 && made.st_mode & S_IFMT == S_IFREG
    fine = fine && lstat(dir, &now) == 0 && now.st_mode & S_IFMT == S_IFDIR
    if fine, let a = real(agentDir), let d = real(dir) { fine = d == a + "/" + sub } else { fine = false }
    guard fine else {
      unlink(file)
      return .problem("\(dir) is not the folder's own \(sub) folder")
    }
    let bytes = Array(template(id: id, name: name).utf8)
    var done = 0
    while done < bytes.count {
      let n = bytes[done...].withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
      if n <= 0 {
        unlink(file)
        return .problem("\(file) could not be made: \(String(cString: strerror(errno)))")
      }
      done += n
    }
    return .created
  }
}
