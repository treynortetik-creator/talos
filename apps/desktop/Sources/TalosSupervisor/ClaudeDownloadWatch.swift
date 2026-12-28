import Foundation
import TalosDesktopCore

/// Looks at the file Claude's installer downloads into (`~/.claude/downloads/claude-<version>-<platform>`, `.zst` for the small one), and
/// says how far it is. It only reads. The size comes from the server the installer loads from.
final class ClaudeDownloadWatch {
  struct File: Equatable { var name: String; var bytes: Int }

  let folder: String
  let size: (_ name: String) -> Int?
  let tell: (ClaudeLoad) -> Void
  /// When the download last grew.
  private(set) var grewAt = Date()
  private var began = Date()
  private var sizes: [String: Int] = [:]
  private var askedAt: [String: Date] = [:]
  private var last: File?
  private var told: ClaudeLoad?
  private var loaded = false
  private var again = false
  /// The small file did not turn out right in this run, and the installer loads the big one (355 MB) instead.
  private(set) var fellBack = false
  private var sawSmall = false
  private var bigAlone: Int?
  private var meter = ClaudeLoad.Meter()

  init(home: String, size: @escaping (String) -> Int?, tell: @escaping (ClaudeLoad) -> Void) {
    folder = home + "/.claude/downloads"
    self.size = size
    self.tell = tell
  }

  static let name = #"^claude-[0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.-]*-darwin-(arm64|x64)(\.zst)?$"#

  /// The downloads there, written to since `since` (nil: all).
  private func files(since: Date?) -> [File] {
    var found: [(File, Double)] = []
    for n in (try? FileManager.default.contentsOfDirectory(atPath: folder)) ?? [] where n.range(of: Self.name, options: .regularExpression) != nil {
      var st = stat()
      guard lstat(folder + "/" + n, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else { continue }
      let at = Double(st.st_mtimespec.tv_sec) + Double(st.st_mtimespec.tv_nsec) / 1e9
      if let since, at < since.timeIntervalSince1970 { continue }
      found.append((File(name: n, bytes: Int(st.st_size)), at))
    }
    return found.sorted { $0.1 > $1.1 }.map(\.0)
  }

  /// Some process has a download open: an installer is at work.
  func inUse() -> Bool {
    files(since: nil).contains { f in
      var pids = [Int32](repeating: 0, count: 64)
      return proc_listpidspath(UInt32(PROC_ALL_PIDS), 0, folder + "/" + f.name, 0, &pids, Int32(pids.count * MemoryLayout<Int32>.size)) > 0
    }
  }

  /// Talos's own run of the installer begins now: what lies there from before is loaded again.
  func startsOver() {
    again = files(since: nil).contains { $0.bytes > 0 }
    (last, loaded, meter, grewAt, began) = (nil, false, .init(), Date(), Date())
    (fellBack, sawSmall, bigAlone) = (false, false, nil)
  }

  /// One look, about once a second.
  func look() {
    let fresh = files(since: began)
    // the small file first: while it is there, the big one beside it is only what comes out of it
    guard let f = fresh.first(where: { $0.name.hasSuffix(".zst") }) ?? fresh.first else { return }
    // the small file goes only after the big one was unpacked from it and checked: a big one that still grows then is a download
    if f.name.hasSuffix(".zst") { (sawSmall, bigAlone) = (true, nil) } else if sawSmall {
      if let had = bigAlone, f.bytes > had { fellBack = true }
      bigAlone = f.bytes
    }
    if f == last {
      // nothing arrives: the time that was left is not true any more
      if var t = told, t.left != nil, Date().timeIntervalSince(grewAt) > 10 { t.left = nil; say(t) }
      return
    }
    let total = total(f.name)
    if loaded, !f.name.hasSuffix(".zst"), total == nil || f.bytes >= total! { return }  // unpacked, not downloaded
    if let last, f.name != last.name || f.bytes < last.bytes { again = true }
    (last, grewAt) = (f, Date())
    let p = DownloadProgress(received: f.bytes, total: total)
    loaded = p.fraction == 1
    say(ClaudeLoad(bytes: p, left: meter.left(p, now: ProcessInfo.processInfo.systemUptime), again: again))
  }

  private func say(_ l: ClaudeLoad) {
    told = l
    tell(l)
  }

  private func total(_ name: String) -> Int? {
    if let known = sizes[name] { return known }
    if let at = askedAt[name], Date().timeIntervalSince(at) < 30 { return nil }
    let n = size(name)
    askedAt[name] = Date()
    if let n, n > 0 { sizes[name] = n }
    return sizes[name]
  }

  /// `claude-2.1.328-darwin-arm64.zst` is `<base>/2.1.328/darwin-arm64/claude.zst` on the server.
  static func address(_ name: String, base: String) -> String? {
    guard let r = name.range(of: "-darwin-", options: .backwards), name.range(of: Self.name, options: .regularExpression) != nil else { return nil }
    let version = name[..<r.lowerBound].dropFirst("claude-".count)
    let zst = name.hasSuffix(".zst")
    return "\(base)/\(version)/darwin-\(name[r.upperBound...].prefix { $0 != "." })/claude" + (zst ? ".zst" : "")
  }
}
