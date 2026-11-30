import Foundation

/// What a download program writes (the twin of apps/bridge/src/guards/os-sandbox-mcp-download.ts): a locked server or headersHelper runs OUTSIDE the
/// sandbox, so `curl -o <file>` or `wget -P <folder>` in its words is a write anywhere the owner can write. The path rule only asks where a program
/// is read from, and lets a target outside the session's folders through, which is exactly what is wrong here. So a word that writes a file is
/// refused, wherever the file goes, unless it writes to the screen (`-`) or nowhere (`/dev/null`).
///
/// Judged: curl and wget (by the program's name or the real file's name), in short clusters (`-sO`, `-so file`, `-o<file>`) and long options
/// (`--output=<file>`, `--output <file>`, and the shortened spellings both programs accept).
/// Also writes: curl's -w/--write-out text, whose `%output{file}` goes to a file (curl 8.3 and later; `-`, `/dev/null` and a text with none are not a
/// write, and a `@file` format is refused because the file may hold one); and wget's -e/--execute, which sets wgetrc commands such as output_document,
/// dir_prefix and logfile (refused whatever it sets).
/// Not judged: any other download program (aria2c, axel, httpie, ...), a `.curlrc` or `.wgetrc` the program reads itself, a config file named with
/// -K, and a plain `wget <url>`, which saves into the folder it starts in (`/` for a server, the session's own folder for a headersHelper).
enum OsSandboxMcpDownload {
  private struct Spec {
    /// Short letters that take a file (the rest of the word, else the next word) and write it.
    var valueWrite: String
    /// Short letters that write with no word of their own (`curl -O`, `wget -r`).
    var flagWrite: String
    /// Every short letter that takes a value, so what follows it is not read as more letters.
    var valued: String
    var longValue: [String]
    var longFlag: [String]
    /// Exact names that begin a writing option's name but do not write.
    var exact: [String]
    /// An option whose value is a text that may name a file to write (`curl -w`).
    var format: (short: String, long: String)?
  }

  private static let curl = Spec(
    valueWrite: "oDc", flagWrite: "O", valued: "oDcKHduXAebwTxFmyYzEtrCQPU",
    longValue: ["output", "output-dir", "dump-header", "cookie-jar", "trace", "trace-ascii", "stderr", "libcurl", "etag-save", "hsts", "alt-svc"],
    longFlag: ["remote-name", "remote-name-all", "create-dirs"], exact: ["cookie"], format: ("w", "write-out"))

  private static let wget = Spec(
    valueWrite: "OPoa", flagWrite: "rme", valued: "OPoaeitTwQlARDIXBU",
    longValue: ["output-document", "directory-prefix", "output-file", "append-output", "save-cookies", "warc-file"],
    longFlag: ["recursive", "mirror", "execute"], exact: [], format: nil)

  private static func quiet(_ v: String?) -> Bool { v == "-" || v == "/dev/null" }

  /// A `-w` text that writes a file: a `%output{file}` (`>>` appends) whose file is not `-` or /dev/null, or a `@file` text, which may hold one.
  private static func formatWrites(_ v: String?) -> Bool {
    guard let v else { return false }
    if v.utf8.starts(with: "@".utf8) { return true }
    let ns = v as NSString
    let open = "%output{"
    func find(_ s: String, from: Int) -> Int {
      ns.range(of: s, options: [.literal], range: NSRange(location: from, length: ns.length - from)).location
    }
    var at = find(open, from: 0)
    while at != NSNotFound {
      let end = find("}", from: at)
      if end == NSNotFound { return true }
      var file = ns.substring(with: NSRange(location: at + 8, length: end - (at + 8)))
      if file.utf8.starts(with: ">>".utf8) { file = String(decoding: Array(file.utf8).dropFirst(2), as: UTF8.self) }
      if !quiet(file) { return true }
      at = find(open, from: end)
    }
    return false
  }

  private static let why = "its command writes a file it fetches (an output flag)"

  /// What these arguments write when the program is curl or wget: a plain line, or nil. `names`: the command's name and its real file's name.
  static func problem(_ names: [String], _ args: [String]) -> String? {
    let spec: Spec
    if names.contains("curl") { spec = curl } else if names.contains(where: { $0 == "wget" || $0 == "wget2" }) { spec = wget } else { return nil }
    func hit(_ list: [String], _ n: String) -> Bool {
      list.contains(n) || (Array(n.utf16).count >= 3 && !spec.exact.contains(n) && list.contains { $0.utf8.starts(with: n.utf8) })
    }
    func next(_ i: Int) -> String? { i + 1 < args.count ? args[i + 1] : nil }
    for i in 0..<args.count {
      let a = args[i]
      if a == "--" { break }
      let u = Array(a.utf16)
      if a.utf8.starts(with: "--".utf8) {
        let eq = u.firstIndex(of: 0x3D)
        let n = String(decoding: u[2..<(eq ?? u.count)], as: UTF16.self)
        let value: String? = eq.map { String(decoding: u[($0 + 1)...], as: UTF16.self) } ?? next(i)
        if hit(spec.longFlag, n) { return why }
        if let f = spec.format, u[2..<(eq ?? u.count)].count >= 3, f.long.utf8.starts(with: n.utf8), formatWrites(value) { return why }
        if hit(spec.longValue, n), !quiet(value) { return why }
        continue
      }
      if !a.utf8.starts(with: "-".utf8) || a == "-" { continue }
      var k = 1
      while k < u.count {
        let l = String(decoding: [u[k]], as: UTF16.self)
        let rest: String? = u.count > k + 1 ? String(decoding: u[(k + 1)...], as: UTF16.self) : next(i)
        if spec.flagWrite.contains(l) { return why }
        if spec.format?.short == l {
          if formatWrites(rest) { return why }
          break
        }
        if spec.valueWrite.contains(l) {
          if !quiet(rest) { return why }
          break
        }
        if spec.valued.contains(l) { break }
        k += 1
      }
    }
    return nil
  }
}
