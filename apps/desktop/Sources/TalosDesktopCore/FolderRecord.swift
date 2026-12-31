import Foundation

/// The repo roots earlier starts found for a thread's folder, which the bridge writes too (apps/bridge/src/supervisor/folder-record.ts, the
/// twin: same file, same rule for which finding counts). The `.git` in a folder can change between two starts, so the settings files of a
/// root an earlier start found stay closed to edits. It only narrows, and never refuses a start: what cannot be read adds nothing.
public enum FolderRecord {
  public static func path(talosHome: String) -> String { talosHome + "/workers/_folders/roots.json" }
  static let cap = 16 * 1024 * 1024
  /// For one folder this many of the first findings are kept, and as many of the newest.
  static let keep = 16

  static func within(_ p: String, _ dir: String) -> Bool { p == dir || p.hasPrefix(dir == "/" ? "/" : dir + "/") }

  /// Whether a finding has what this app reads of it.
  static func fit(_ e: [String: Any]) -> Bool {
    guard let at = e["at"] as? String, let top = e["top"] as? String, let roots = e["roots"] as? [String] else { return false }
    return !roots.isEmpty && ([at, top] + roots).allSatisfy { $0.hasPrefix("/") }
  }

  /// The file's findings that can be read; none when there is no file yet. `whole`: false when the file or a finding in it cannot be read
  /// (never written over).
  static func entries(_ talosHome: String) -> (list: [[String: Any]], whole: Bool) {
    var st = stat()
    if lstat(path(talosHome: talosHome), &st) != 0 { return ([], errno == ENOENT) }
    guard let d = WorkerHook.readSmall(path(talosHome: talosHome), cap: cap),
      let all = ((try? JSONSerialization.jsonObject(with: d)) as? [String: Any])?["entries"] as? [Any]
    else { return ([], false) }
    let list = all.compactMap { $0 as? [String: Any] }.filter(fit)
    return (list, list.count == all.count)
  }

  /// The roots of earlier starts that count for `folder`: in the finding's top and below it, but not under a repo that begins below every
  /// folder it told of (an ordinary repo inside that one).
  public static func roots(talosHome: String, folder: String) -> [String] {
    let me = WorkerHook.resolved(folder) ?? folder
    let nearest = WorkerHook.gitRoot(of: me)
    var out: [String] = []
    for e in entries(talosHome).list {
      guard let at = e["at"] as? String, let top = e["top"] as? String, let roots = e["roots"] as? [String],
        within(at, top)
      else { continue }
      if within(me, top) {
        var shared = me
        while !within(at, shared) { shared = (shared as NSString).deletingLastPathComponent }
        if let nearest, nearest != shared, within(nearest, shared) { continue }
      } else if at != folder {
        continue
      }
      for r in roots where !out.contains(r) { out.append(r) }
    }
    return out
  }

  /// Writes down what this start found for `folder`. The audit log's word when it could not: the record is damaged, or a write failed.
  public static func note(talosHome: String, folder: String) -> String? {
    guard entries(talosHome).whole else { return "worker_folder_record_unreadable" }
    let me = WorkerHook.resolved(folder) ?? folder
    let found = WorkerHook.gitRoots(of: me)
    guard found.problem == nil, let top = found.roots.first, top != me || found.roots.count > 1 else { return nil }
    func known(_ all: [[String: Any]]) -> Bool {
      all.contains {
        $0["at"] as? String == me && $0["top"] as? String == top && Set(found.roots).isSubset(of: $0["roots"] as? [String] ?? [])
      }
    }
    if known(entries(talosHome).list) { return nil }
    let file = path(talosHome: talosHome)
    guard lock(file) else { return "worker_folder_record_failed" }
    defer { rmdir(file + ".lock") }
    // read again under the lock: the bridge may have written since
    let now = entries(talosHome)
    guard now.whole else { return "worker_folder_record_unreadable" }
    if known(now.list) { return nil }
    var all = now.list.filter { !gone($0["at"] as? String ?? "") }
    let own = all.indices.filter { all[$0]["at"] as? String == me }
    if own.count >= 2 * keep { all.remove(at: own[keep]) }
    all.append(["at": me, "top": top, "roots": found.roots, "rules": found.roots.map { _ in NSNull() }])
    guard let data = try? JSONSerialization.data(withJSONObject: ["v": 1, "entries": all], options: [.withoutEscapingSlashes]),
      data.count <= cap, (try? AtomicFile.write(data, to: file)) != nil
    else { return "worker_folder_record_failed" }
    return nil
  }

  /// Whether nothing is at `p` any more: its findings go, as a path used again later may hold another repo.
  static func gone(_ p: String) -> Bool {
    var st = stat()
    return lstat(p, &st) != 0 && (errno == ENOENT || errno == ENOTDIR)
  }

  /// Takes the lock the bridge takes too (the folder `<file>.lock`), for a moment's wait; one older than two seconds was left by a crash.
  static func lock(_ file: String) -> Bool {
    let lock = file + ".lock"
    try? FileManager.default.createDirectory(
      atPath: (file as NSString).deletingLastPathComponent, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    for _ in 0..<150 {
      if mkdir(lock, 0o700) == 0 { return true }
      guard errno == EEXIST else { return false }
      var st = stat()
      if lstat(lock, &st) == 0, abs(time(nil) - st.st_mtimespec.tv_sec) > 2 { rmdir(lock) }
      usleep(20_000)
    }
    return false
  }
}
