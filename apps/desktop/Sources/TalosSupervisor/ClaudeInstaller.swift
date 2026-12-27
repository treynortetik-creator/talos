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
  public var timeout: Double = 600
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
    let dir = workDir + "/.talos-claude-" + UUID().uuidString
    do { try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]) } catch {
      log("claude installer: could not make \(dir): \(error.localizedDescription)")
      return "Talos couldn't make a folder to run the Claude Code installer in. Press Retry. \(last)"
    }
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let tools = zstdStandIn(in: dir)
    let r = MacProxy.eitherWay(env) {
      var e = Self.minimalEnv($0)
      if let tools { e["PATH"] = BundledTools.appending(toPath: e["PATH"], dir: tools) }
      return ProcessRunner.run([bash, scriptPath, version], env: e, cwd: dir, timeout: timeout, killGroup: true)
    }
    if r.timedOut {
      log("claude installer: stopped after \(Int(timeout)) s")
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

  /// HOME, PATH and the proxy settings; nothing else of the owner's environment reaches the installer.
  static func minimalEnv(_ env: [String: String]) -> [String: String] {
    var e: [String: String] = ["HOME": env["HOME"] ?? NSHomeDirectory(), "PATH": env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin", "LC_ALL": "C"]
    for k in ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"] {
      if let v = env[k] { e[k] = v }
    }
    return e
  }
}
