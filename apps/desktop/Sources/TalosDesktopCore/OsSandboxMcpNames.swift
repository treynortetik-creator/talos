import Foundation

/// The names a locked MCP entry may not start (the OS sandbox's extra lock, OsSandboxMcpHarden.swift; the twin of apps/bridge/src/guards/os-sandbox-mcp-names.ts):
/// shells, interpreters, runners and wrappers, and the rules that read a word piece by piece. Both sides hold the same lists and make the same decisions
/// (the shared recipe and golden in Tests/Fixtures/os-sandbox pin them). Pure: nothing here writes.
enum OsSandboxMcpNames {
  /// Programs that start another program from their own arguments: a server through one is not what its entry says. The same list is in
  /// apps/bridge/src/guards/os-sandbox-mcp-names.ts, word for word; every name here runs a command it is given, and nothing else is in it.
  static let wrappers: Set<String> = [
    // run the command after their own options
    "env", "nohup", "xargs", "timeout", "nice", "stdbuf", "busybox", "sudo", "doas", "exec", "command",
    // macOS and BSD: keep the Mac awake around a command, pick a CPU type, time a command, record a command's terminal, run what `-exec` names
    "caffeinate", "arch", "time", "script", "find",
    // macOS developer and system tools that start a program named in their arguments (a developer-tool shim, a sandbox profile, a job, a scheduling class, an app with arguments)
    "xcrun", "sandbox-exec", "launchctl", "open", "taskpolicy",
    // start the command in another root, session, lock or terminal
    "chroot", "setsid", "flock", "lockf", "ssh-agent", "unbuffer", "screen", "tmux",
    // repeat or fan out a command
    "watch", "parallel",
    // set priority, CPU or namespace for a command, or run it as another user or group
    "ionice", "chrt", "taskset", "numactl", "setpriv", "unshare", "nsenter", "sg", "su", "runuser", "pkexec", "fakeroot", "systemd-run",
    // debuggers and tracers: they start the program they are given
    "dtruss", "dtrace", "xctrace", "leaks", "lldb", "gdb", "valgrind", "strace", "ltrace",
    // Homebrew's coreutils and findutils names for the ones above
    "gtimeout", "genv", "gnice", "gnohup", "gstdbuf", "gxargs", "gfind",
  ]
  static let shells: Set<String> = ["sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh", "nu", "xonsh", "elvish", "mksh", "ash", "yash"]
  /// Interpreters: a program that runs the code it is given. As a stdio command with a script file one is kept; behind another program, or as a headersHelper, never.
  private static let interpreterName = try? NSRegularExpression(
    pattern: #"^(?:python[0-9.]*|node|nodejs|bun|deno|perl[0-9.]*|ruby[0-9.]*|lua[0-9.]*|luajit|php[0-9.]*|osascript|awk|gawk|mawk|nawk|tclsh[0-9.]*|wish[0-9.]*|rscript|expect|swift|julia|pwsh|groovy|escript|racket|guile|irb|jshell|pypy[0-9.]*|r|java)\z"#)
  private static let runnerName = try? NSRegularExpression(pattern: #"^(?:npx|uvx|bunx|pnpx|npm|pnpm|yarn|uv|pipx|bun|deno)\z"#)
  private static let pythonLikeName = try? NSRegularExpression(pattern: #"^(?:python|pypy)[0-9.]*\z"#)
  private static let runnerCluster = try? NSRegularExpression(pattern: #"^-[A-Za-z]*c"#)
  private static let glued = try? NSRegularExpression(pattern: #"^-[A-Za-z]."#)

  private static func test(_ re: NSRegularExpression?, _ s: String) -> Bool {
    re?.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil
  }

  static func isRunner(_ n: String) -> Bool { test(runnerName, n) }
  /// Is this program name python or pypy, by version (`python3.12`, `pypy3.10`)?
  static func isPythonLike(_ n: String) -> Bool { test(pythonLikeName, n) }

  /// A character a shell reads (a quote, a backslash, `;`, `&`, `|`, `<`, `>`, `$`, a backtick, a glob or bracket character, `!`, `#`, `~`, a line break). A headersHelper line
  /// holding one is refused, and so is a stdio argument: a program given such a word may hand it to a shell, which then reads another name out of it (`'sh'`, a backslash
  /// before the s, and `s""h` are `sh`). The twin of SHELL_META in os-sandbox-mcp-names.ts; the two hold the same characters.
  private static let shellMetaText = ";&|<>$`\\\"'*?(){}[]!#~\n\r"
  static let shellMeta = CharacterSet(charactersIn: shellMetaText)
  private static let shellMetaScalars: Set<UInt32> = Set(shellMetaText.unicodeScalars.map { $0.value })

  /// A whole argument that is a plain https address: none of its characters hides a name, so it is read though it holds `?`, `#` or `=`. Case-sensitive; the twin of PLAIN_HTTPS_URL in os-sandbox-mcp-names.ts (`\z` is that side's `$`).
  private static let plainHttpsURL = try? NSRegularExpression(pattern: #"^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._%/=?#+:@,-]*)?\z"#)
  static func isPlainHttpsURL(_ s: String) -> Bool { test(plainHttpsURL, s) }

  /// A character outside plain ASCII: the disk folds some of them onto ASCII letters (U+017F, a long s, is an `s`), so a name holding one is not read.
  static func hasNonAscii(_ s: String) -> Bool { s.unicodeScalars.contains { $0.value > 0x7F } }

  /// A name as the lists read it: ASCII capitals lower-cased (the Mac's disk does not tell `ARCH` from `arch`).
  static func lc(_ n: String) -> String {
    String(String.UnicodeScalarView(n.unicodeScalars.map { $0.value >= 0x41 && $0.value <= 0x5A ? UnicodeScalar($0.value + 32)! : $0 }))
  }

  static func base(_ p: String) -> String { (p as NSString).lastPathComponent }

  /// JavaScript's `startsWith`: by code unit, so a combining mark after the prefix does not hide it.
  static func starts(_ s: String, _ prefix: String) -> Bool { s.utf8.starts(with: prefix.utf8) }

  /// Does this program name start another program from what it is given, or run code written to it?
  static func startsProgram(_ n: String) -> Bool { wrappers.contains(n) || shells.contains(n) || test(interpreterName, n) }

  /// Is this folder itself written anywhere in the word? Only for a folder whose path holds a character a word is cut at (a space), which the pieces
  /// cannot show whole. Doubled slashes count as one; the leading `/` may be missing; the name must end there (the end, a `/` or such a character).
  /// Both come folded as the disk compares names.
  static func namesFolder(_ word: String, _ folder: String) -> Bool {
    let bare = Array(folder.utf8.dropFirst())
    func cuts(_ c: UInt8) -> Bool { separators.contains(UInt32(c)) || shellMetaScalars.contains(UInt32(c)) }
    guard bare.contains(where: cuts) else { return false }
    var text: [UInt8] = []
    for c in word.utf8 where c != 0x2F || text.last != 0x2F { text.append(c) }
    let found = Data(text)
    var from = found.startIndex
    while let r = found.range(of: Data(bare), in: from..<found.endIndex) {
      if r.upperBound == found.endIndex || found[r.upperBound] == 0x2F || cuts(found[r.upperBound]) { return true }
      from = r.lowerBound + 1
    }
    return false
  }

  private static let separators: Set<UInt32> = [0x20, 0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x3D, 0x3A, 0x2C]

  /// The pieces of a word: the word itself; the parts between spaces, `=`, `:`, `,` and the characters a shell reads; and, for each of those that is a short flag with its value glued
  /// on (`-cpython3`), that value. A command line written into one word is so read word by word.
  static func pieces(_ word: String) -> [String] {
    var out = [word]
    var cur = String.UnicodeScalarView()
    for u in word.unicodeScalars {
      if separators.contains(u.value) || shellMetaScalars.contains(u.value) {
        if !cur.isEmpty { out.append(String(cur)) }
        cur = String.UnicodeScalarView()
      } else {
        cur.append(u)
      }
    }
    if !cur.isEmpty { out.append(String(cur)) }
    for p in out where test(glued, p) { out.append(String(String.UnicodeScalarView(p.unicodeScalars.dropFirst(2)))) }
    return out
  }

  /// Every stretch of a word that may be a path, one with a space in its name included: from the start of the word or right after any character a word is
  /// cut at (or an `@`), to before any such character or the end; those holding a `/` or starting with `~`, and a glued flag's value. Nil: too many to check.
  static func pathStretches(_ word: String) -> [String]? {
    let all = Array(word.unicodeScalars)
    if !all.contains("/") && !all.contains("~") { return [] }
    let cuts = all.indices.filter { separators.contains(all[$0].value) || shellMetaScalars.contains(all[$0].value) }
    let starts = [0] + all.indices.filter { all[$0] == "@" || separators.contains(all[$0].value) || shellMetaScalars.contains(all[$0].value) }.map { $0 + 1 }, ends = cuts + [all.count]
    // starts times ends: a word with up to 63 cut characters is checked, one with more is refused
    if starts.count * ends.count > 4096 { return nil }
    var out: [String] = []
    for a in starts {
      for b in ends where b > a && (all[a] == "~" || all[a..<b].contains("/")) { out.append(String(String.UnicodeScalarView(all[a..<b]))) }
    }
    for p in out where test(glued, p) { out.append(String(String.UnicodeScalarView(p.unicodeScalars.dropFirst(2)))) }
    return out
  }

  /// Are these too many to check? Looking up a path costs by its folders, so the count is the `/` in every stretch of every word, summed (`pathStretches`;
  /// counted without building one). It is asked before anything is looked up.
  static func tooManyPaths(_ words: [String]) -> Bool {
    func cuts(_ u: Unicode.Scalar) -> Bool { separators.contains(u.value) || shellMetaScalars.contains(u.value) }
    var cost = 0
    for word in words {
      var starts = 1
      var ends = word.unicodeScalars.filter(cuts).count + 1
      for c in word.unicodeScalars {
        if cuts(c) {
          starts += 1
          ends -= 1
        } else if c == "@" {
          starts += 1
        } else if c == "/" {
          cost += starts * ends
        }
      }
    }
    return cost > 20_000
  }

  /// Is any word (or any piece of one) a shell, an interpreter or a wrapper, by its name or, for an absolute path that exists, the name of the file it
  /// leads to? The program a wrapper starts is among its arguments, so a wrapper missing from the list is still caught here. One word is let through:
  /// `exec` as an argument of npm or pnpm (`npm exec pkg`, `pnpm exec pkg`), where it is the runner's own subcommand; what it starts is another word here.
  static func startsFromArguments(_ words: [String], execOk: Bool) -> Bool {
    for w in words {
      if execOk && w == "exec" { continue }
      for p in pieces(w) + (pathStretches(w) ?? []) {
        // the single letter `r` (the R language) is a name only as a bare whole word: the last part of `ssh://h/r`, or the tail of `-vr`, is a letter (R by a path that exists is caught below)
        let name = lc(base(p))
        if startsProgram(name), name != "r" || (p == w && !p.utf8.contains(0x2F)) { return true }
        if starts(p, "/"), let r = try? OsSandboxPaths.real(p), startsProgram(lc(base(r))) { return true }
      }
    }
    return false
  }

  /// The option of a runner that takes a whole shell line (`npx -c`, `npm exec --call`, `pnpm exec --shell-mode`), by any spelling the runner reads:
  /// `-c` in a cluster, a long name or a shortened one.
  static func runnerLineOption(_ a: String) -> Bool {
    if test(runnerCluster, a) { return true }
    guard starts(a, "--") else { return false }
    let name = String(String.UnicodeScalarView(a.unicodeScalars.dropFirst(2).prefix { $0 != "=" }))
    return name.unicodeScalars.count >= 2 && ("call".hasPrefix(name) || "shell-mode".hasPrefix(name))
  }
}
