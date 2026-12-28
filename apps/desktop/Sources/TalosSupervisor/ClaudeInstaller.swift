import CryptoKit
import TalosDesktopCore
import Foundation

/// Installs Claude Code with Anthropic's own installer script, only when `claude` is missing. The script is the exact copy this Talos was
/// released with, inside the signed app (`Contents/Resources/claude-install.sh`, fetched and sha256-checked by `bundle-tools.sh` at build
/// time): nothing is downloaded to get it, so it cannot change under the app. Its sha256 is checked again before it runs, with the
/// pinned version, a clean environment and no terminal. The script itself fetches the Claude Code binary and checks it against
/// Anthropic's manifest.
public struct ClaudeInstaller: Sendable {
  /// sha256 of the installer script as it was when this Talos was released (2026-11-19), and the Claude Code version it is asked for.
  /// `bundle-tools.sh` pins the same hash. Bump both together.
  public static let pinnedScriptSHA256 = "2c5506d110560bf618bbe88f678f2c2a0047c86a9c6585fc84976120b1de0b44"
  public static let pinnedVersion = "2.1.328"

  /// The copy inside the app; nil for a build that has none (a development build).
  public var scriptPath: String?
  public var sha256: String
  public var version: String
  public var env: [String: String]
  public var bash = "/bin/bash"
  /// The bun inside the app: it stands in for `zstd`, which a Mac does not have. nil (a development build): the script does as it always did.
  public var bun: String? = BundledTools.dir.map { $0 + "/bun" }
  /// The most the whole run may take. A download that still grows is not cut off; one where nothing came for `stall` seconds is.
  public var timeout: Double = 3600
  public var stall: Double = 600
  /// Where the script loads Claude from: asked for the size of the file, for the page.
  public var downloads = "https://downloads.claude.ai/claude-code-releases"
  /// How far the download is, about once a second; nil when the installer is over.
  public var onLoad: @Sendable (ClaudeLoad?) -> Void = { _ in }
  /// Ends the script when Talos quits, and what a crashed Talos left.
  var children = SetupChildren.shared
  /// Where Claude Code lands (`~/.local/bin/claude`); checked after the script ran.
  public var expectedBinary: String
  public var workDir: String
  /// What the script said and why a step failed goes here (the app's log), never to the owner's screen.
  public var log: @Sendable (String) -> Void = { _ in }

  public init(
    env: [String: String], home: String, workDir: String, scriptPath: String?, sha256: String = ClaudeInstaller.pinnedScriptSHA256,
    version: String = ClaudeInstaller.pinnedVersion
  ) {
    self.env = env
    self.workDir = workDir
    self.scriptPath = scriptPath
    self.sha256 = sha256
    self.version = version
    expectedBinary = home + "/.local/bin/claude"
  }

  /// nil: installed. Otherwise what to tell the owner: plain words and Retry, never the script's own output (that is logged).
  public func run() -> String? {
    let last = ClaudeCodeUpgrade.lastResort
    guard version.range(of: #"^[0-9]+\.[0-9]+\.[0-9]+$"#, options: .regularExpression) != nil else {
      log("claude installer: the version this Talos asks for (\(version)) is not a plain version number")
      return "Talos can't install Claude Code with this build. Press Retry. \(last)"
    }
    guard let scriptPath, let data = FileManager.default.contents(atPath: scriptPath) else {
      log("claude installer: no script inside this build")
      return "This build of Talos has no Claude Code installer inside it. Press Retry. \(last)"
    }
    let got = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    guard got == sha256 else {
      log("claude installer: checksum \(got) is not the pinned one")
      return "The Claude Code installer inside this Talos is not the one it was released with, so Talos did not run it. Reinstall Talos, then press Retry."
    }
    CloneProvisioner.sweepStale(".talos-claude-", in: workDir)
    let dir = workDir + "/.talos-claude-" + UUID().uuidString
    do { try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]) } catch {
      log("claude installer: could not make \(dir): \(error.localizedDescription)")
      return "Talos couldn't make a folder to run the Claude Code installer in. Press Retry. \(last)"
    }
    defer { try? FileManager.default.removeItem(atPath: dir) }
    defer { onLoad(nil) }
    let watch = ClaudeDownloadWatch(home: env["HOME"] ?? NSHomeDirectory(), size: serverSize, tell: onLoad)
    children.endLeftovers()
    switch waitForOthers(watch) {
    case .none: break
    case .installed: return nil
    case .stillAtIt: return ClaudeCodeUpgrade.busy
    }
    let tools = zstdStandIn(in: dir)
    var smallAgain = true
    var curl = curlStandIn(in: dir)
    func install() -> RunResult {
      MacProxy.eitherWay(env) {
        var e = Self.minimalEnv($0)
        if let tools { e["PATH"] = BundledTools.appending(toPath: e["PATH"], dir: tools) }
        if let curl, let path = e["PATH"] { e["PATH"] = curl + ":" + path }
        func once() -> RunResult {
          watch.startsOver()
          return children.run([bash, scriptPath, version], env: e, cwd: dir, timeout: timeout) {
            watch.look()
            return Date().timeIntervalSince(watch.grewAt) < stall && !(smallAgain && watch.fellBack)
          }
        }
        let first = once()
        guard smallAgain, watch.fellBack else { return first }
        // the script itself goes straight to the big file: a second small one is a third of it. Once; then the big one may come
        log("claude installer: the small download was spoiled, trying it once more before the big one")
        smallAgain = false
        return once()
      }
    }
    var r = install()
    if curl != nil, !r.ok, !r.timedOut {
      log("claude installer: exit \(r.status) with \(version) alone, now the script's own way: \(CloneProvisioner.said(r))")
      curl = nil
      r = install()
    }
    if r.timedOut {
      log("claude installer: stopped: nothing came for \(Int(stall)) s, or \(Int(timeout)) s were over")
      return "Installing Claude Code took too long and was stopped. Press Retry. \(last)"
    }
    guard r.ok else {
      log("claude installer: exit \(r.status): \(CloneProvisioner.said(r))")
      return "Installing Claude Code failed. Press Retry. \(last)"
    }
    guard FileManager.default.isExecutableFile(atPath: expectedBinary) else {
      log("claude installer: finished but \(expectedBinary) is not there")
      return "The Claude Code installer finished, but Claude Code is not where it should be. Press Retry. \(last)"
    }
    return nil
  }

  private enum Others { case none, installed, stillAtIt }

  /// An installer Talos did not start (the person's own) loads into the same file: it is left alone, and Talos waits until it is over.
  private func waitForOthers(_ watch: ClaudeDownloadWatch) -> Others {
    guard watch.inUse() else { return .none }
    log("claude installer: another one is at work, waiting for it")
    let began = Date()
    var quiet = 0  // between its steps nobody has the file open for a moment
    while quiet < 3 {
      if Date().timeIntervalSince(watch.grewAt) > stall { return .stillAtIt }
      watch.look()
      Thread.sleep(forTimeInterval: 1)
      quiet = watch.inUse() ? 0 : quiet + 1
    }
    let made = (try? FileManager.default.attributesOfItem(atPath: expectedBinary))?[.modificationDate] as? Date
    return made.map { $0 >= began } == true && FileManager.default.isExecutableFile(atPath: expectedBinary) ? .installed : .none
  }

  /// The size the server gives for a file of the installer's; nil when it does not say.
  private func serverSize(_ name: String) -> Int? {
    guard let url = ClaudeDownloadWatch.address(name, base: downloads), let scheme = URLComponents(string: url)?.scheme else { return nil }
    let r = MacProxy.eitherWay(env) {
      ProcessRunner.run(["/usr/bin/curl", "-q", "--proto", "=" + scheme, "-fsSI", "--max-time", "8", "--", url], env: Self.minimalEnv($0), timeout: 10)
    }
    return r.ok ? CloneProvisioner.contentLength(r.out) : nil
  }

  /// With a `zstd` on the PATH the script downloads Claude Code compressed (about 120 MB, not 350). A folder with one made of the app's own
  /// bun, for the end of the PATH; nil when there is no bun. The script checks what comes out against Anthropic's checksum and
  /// downloads the plain file when it does not match, so a stand-in that fails costs time, never a wrong program.
  func zstdStandIn(in dir: String) -> String? {
    guard let bun, FileManager.default.isExecutableFile(atPath: bun) else { return nil }
    let tools = dir + "/tools"
    let text = """
      #!/bin/sh
      # zstd -d -q -c FILE, the one call the installer makes
      for f; do :; done
      cd / && exec \(LaunchSpec.shellQuote(bun)) --no-env-file -e 'await Bun.write(Bun.stdout, new Response(Bun.file(process.argv[1]).stream().pipeThrough(new DecompressionStream("zstd"))))' "$f"
      """
    do { try FileManager.default.createDirectory(atPath: tools, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]) } catch { return nil }
    return FileManager.default.createFile(atPath: tools + "/zstd", contents: Data(text.utf8), attributes: [.posixPermissions: 0o700]) ? tools : nil
  }

  /// The script asks the server for the newest version, loads that one (120 MB), and has it load the version it was asked for (120 MB more).
  /// A folder for the front of the PATH with a `curl` that answers this one question with the wanted version, and hands every other call to
  /// the real curl as it came. So the script loads only that one, from the same place, and checks it against Anthropic's checksums as ever;
  /// its `install` then finds that it is the wanted version itself. nil when the folder can't stand in a PATH.
  func curlStandIn(in dir: String) -> String? {
    let first = dir + "/first"
    guard !first.contains(":") else { return nil }
    let text = """
      #!/bin/sh
      for url; do :; done
      if [ "$url" = \(LaunchSpec.shellQuote(downloads + "/latest")) ]; then echo \(LaunchSpec.shellQuote(version)); exit 0; fi
      PATH="${PATH#*:}"
      exec curl "$@"
      """
    do { try FileManager.default.createDirectory(atPath: first, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]) } catch { return nil }
    return FileManager.default.createFile(atPath: first + "/curl", contents: Data(text.utf8), attributes: [.posixPermissions: 0o700]) ? first : nil
  }

  /// HOME, PATH and the proxy settings; nothing else of the owner's environment reaches the installer.
  static func minimalEnv(_ env: [String: String]) -> [String: String] {
    var e: [String: String] = ["HOME": env["HOME"] ?? NSHomeDirectory(), "PATH": env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin", "LC_ALL": "C"]
    for k in ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"] {
      if let v = env[k] { e[k] = v }
    }
    return e
  }
}
