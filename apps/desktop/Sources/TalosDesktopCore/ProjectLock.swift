import Foundation

/// What keeps the commands of a project out of the folders its file tools are closed on: the Mac's twin of
/// apps/bridge/src/supervisor/project-lock.ts, which says why and how. Every command the session runs starts through a small file of ours
/// (CLAUDE_CODE_SHELL) in the Mac's own sandbox, under rules that allow everything but those folders and the Talos home. The rules both sides write are in
/// packages/protocol/fixtures/projects.json.
public struct ProjectLock: Equatable, Sendable {
  public static let sandbox = "/usr/bin/sandbox-exec"
  public static let shellEnv = "CLAUDE_CODE_SHELL"

  /// The file CLAUDE_CODE_SHELL names.
  public var shell: String
  public var rulesFile: String
  public var rules: String
  public var script: String
  public var closed: [String]

  /// The lock of one start; nothing is written. `closed`: `ProjectStart.closed`.
  public init(talosHome: String, threadId: String, closed: [String], env: [String: String]) {
    let home = OsSandboxFolder.realOf(talosHome)
    let dir = home + "/workers/\(threadId)/shell"
    var seen = Set<String>()
    let places = closed.map(OsSandboxFolder.realOf).filter { seen.insert($0).inserted }  // the sandbox goes by where a place really is
    self.closed = places + [home]
    let own = [env[Self.shellEnv], env["SHELL"]].compactMap { $0 }.first {
      $0.hasPrefix("/") && ["zsh", "bash"].contains(($0 as NSString).lastPathComponent) && access($0, X_OK) == 0
    } ?? "/bin/zsh"
    shell = dir + "/" + (own as NSString).lastPathComponent
    rulesFile = dir + "/rules.sb"
    rules = Self.text(closed: places, home: home)
    let q = { (s: String) in "'" + s.replacingOccurrences(of: "'", with: "'\\''") + "'" }
    script = "#!/bin/sh\nexec \(Self.sandbox) -f \(q(rulesFile)) \(q(own)) \"$@\"\n"
  }

  /// Browsers that lock their own helpers in, which no program in a sandbox can do. The helpers may leave ours for that; the browser stays in it.
  private static let browsers = ["Google Chrome", "Chromium", "Microsoft Edge", "Brave Browser"]

  /// The rules: everything is allowed but `closed` and the Talos `home`, by any name and wherever they would be moved. Only the app's own
  /// python can be read in there: on a Mac without developer tools `python3` and `git` are in it (`BundledPython`).
  public static func text(closed: [String], home: String) -> String {
    let all = closed + [home]
    func each(_ word: String, _ paths: [String]) -> String {
      paths.map { "(\(word) \"" + $0.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\")" }
        .joined(separator: " ")
    }
    var above = Set<String>()
    for p in all {
      var d = (p as NSString).deletingLastPathComponent
      while d.count > 1 {
        above.insert(d)
        d = (d as NSString).deletingLastPathComponent
      }
    }
    // the order JavaScript's sort() gives
    let parents = above.sorted { Array($0.utf16).lexicographicallyPrecedes(Array($1.utf16)) }
    let helpers = "^/Applications/(\(browsers.joined(separator: "|")))\\.app/Contents/Frameworks/[^/]+\\.framework/Versions/[^/]+/Helpers/[^/]+\\.app/Contents/MacOS/[^/]+$"
    return """
      (version 1)
      (allow default)
      (allow process-exec* (literal "/bin/ps") (literal "/usr/bin/top") (with no-sandbox))
      (allow process-exec* (regex #"\(helpers)") (with no-sandbox))
      (deny file-write* \(each("subpath", browsers.map { "/Applications/\($0).app" })))
      (deny file-read* file-write* file-link \(each("subpath", all)))
      (allow file-read-metadata \(each("literal", [home])))
      (allow file-read* \(each("subpath", [BundledPython.installFolder(appHome: home)])))
      (deny file-write-unlink \(each("literal", parents)))

      """
  }

  public func write() throws {
    try AtomicFile.write(Data(rules.utf8), to: rulesFile)
    try AtomicFile.write(Data(script.utf8), to: shell, mode: 0o700)
  }

  /// The arguments of `sandbox` that try the lock as written: it holds when they print `runs` and nothing else.
  public var tryArguments: [String] {
    let look = "w=$1; shift; (: >> \"$w\") 2>/dev/null && echo open; for f; do ls \"$f\" >/dev/null 2>&1 && echo open; done; echo runs"
    return ["-f", rulesFile, "/bin/sh", "-c", look, "sh", shell] + closed.filter { FileManager.default.fileExists(atPath: $0) }
  }
  public static let holds = "runs\n"
  public static let problem = "this Mac could not keep the agent's folder closed to this project; restart your Mac, then try again"
}
