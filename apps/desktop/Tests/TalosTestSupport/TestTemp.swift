import Foundation

/// Where the tests make their temp folders and files: `TMPDIR` when it is an existing absolute directory (macOS's `NSTemporaryDirectory()`
/// ignores it, and CI points it at a folder the antivirus skips), else `NSTemporaryDirectory()`; it ends in "/". Keep sockets off this base: a
/// socket path has 103 usable bytes on macOS, so the tmux sockets live under /tmp (`-L`, with `TMUX_TMPDIR` unset).
public enum TestTemp {
  public static let base: String = resolve(ProcessInfo.processInfo.environment["TMPDIR"])
  public static var url: URL { URL(fileURLWithPath: base, isDirectory: true) }

  /// `p` with every link resolved, as `realpath` gives it: `/private/var/...` for the default TMPDIR. Not
  /// `URL.resolvingSymlinksInPath`, which drops `/private` again, so a path made with it is not the one the code under test (which
  /// asks `realpath`) answers with. For a test root whose paths are compared whole.
  public static func real(_ p: String) throws -> String {
    guard let r = realpath(p, nil) else { throw CocoaError(.fileNoSuchFile) }
    defer { free(r) }
    return String(cString: r)
  }

  public static func resolve(_ tmpdir: String?) -> String {
    var isDir: ObjCBool = false
    guard let t = tmpdir, t.hasPrefix("/"), FileManager.default.fileExists(atPath: t, isDirectory: &isDir), isDir.boolValue
    else { return NSTemporaryDirectory() }
    return t.hasSuffix("/") ? t : t + "/"
  }

  /// `file://` + `path`, percent-encoded as a URL needs it, so a temp folder with a space (a TMPDIR such as "/private/tmp/my files/") is
  /// one address and not an exit-3 "malformed URL" from curl. For test fixtures only: production feeds and repos are https.
  public static func fileURL(_ path: String) -> String {
    "file://" + (path.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? path)
  }
}
