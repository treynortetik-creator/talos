import Foundation
import Testing
@testable import TalosDesktopCore

/// The app finds its own helper folder wherever it lives: ~/Applications, /Applications or any other folder. Nothing may assume one place
/// (a second user's Talos was in ~/Applications and her install said "bun is not installed").
@Suite("Bundled tools location")
struct BundledToolsLocationTests {
  /// A fake home with an app in `appFolder` (relative to the home) that ships bun in Contents/Helpers.
  func fakeApp(in appFolder: String) throws -> (home: String, app: String) {
    let home = NSTemporaryDirectory() + "talos-fakehome-" + UUID().uuidString
    let app = home + "/" + appFolder + "/Talos.app"
    let helpers = app + "/Contents/Helpers"
    try FileManager.default.createDirectory(atPath: helpers, withIntermediateDirectories: true)
    let bun = helpers + "/bun"
    FileManager.default.createFile(atPath: bun, contents: Data("#!/bin/sh\n".utf8), attributes: [.posixPermissions: 0o755])
    return (home, app)
  }

  @Test func theHelpersOfTheRunningAppAreFoundUnderHomeApplications() throws {
    for folder in ["Applications", "Applications/Tools", "Desktop/My Apps"] {
      let (home, app) = try fakeApp(in: folder)
      defer { try? FileManager.default.removeItem(atPath: home) }
      #expect(BundledTools.resolve(bundlePath: app) == app + "/Contents/Helpers", "folder \(folder)")
    }
  }

  @Test func theHelpersAreOnThePathTheInstallerGetsWhateverTheFolder() throws {
    let (home, app) = try fakeApp(in: "Applications")
    defer { try? FileManager.default.removeItem(atPath: home) }
    let dir = BundledTools.resolve(bundlePath: app)
    let env = LoginShellEnv.build(shellEnv: ["PATH": "/usr/bin:/bin"], overrides: [:], bundledTools: dir, appBundle: AppBundle.resolve(bundlePath: app))
    #expect(env["PATH"] == "/usr/bin:/bin:" + app + "/Contents/Helpers", "the app's own folder, last: a Mac's own tools still win")
    // the install steps' own environment (no pnpm on the Mac: the bundled bun does the packages)
    let install = BundledTools.jsRuntimeEnv(env, isExecutable: { $0 == app + "/Contents/Helpers/bun" })
    #expect(install["TALOS_JS_RUNTIME"] == "bun")
    #expect(LoginShellEnv.which("bun", path: install["PATH"], isExecutable: { $0 == app + "/Contents/Helpers/bun" }) == app + "/Contents/Helpers/bun")
  }

  @Test func noSourceFileNamesOneInstallFolder() throws {
    let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("Sources")
    let walker = try #require(FileManager.default.enumerator(at: sources, includingPropertiesForKeys: nil))
    var hits: [String] = []
    for case let url as URL in walker where url.pathExtension == "swift" {
      let text = (try? String(contentsOf: url, encoding: .utf8)) ?? ""
      if text.contains("/Applications/Talos.app") { hits.append(url.lastPathComponent) }
    }
    #expect(hits.isEmpty, "these name /Applications/Talos.app: \(hits)")
  }

  /// The bundled bun and tmux run from a bundle under ~/Applications with no Homebrew anywhere on the PATH.
  @Test func theBundledToolsRunWithNoHomebrewOnThePath() throws {
    let home = NSTemporaryDirectory() + "talos-nobrew-" + UUID().uuidString
    let helpers = home + "/Applications/Talos.app/Contents/Helpers"
    defer { try? FileManager.default.removeItem(atPath: home) }
    try FileManager.default.createDirectory(atPath: helpers, withIntermediateDirectories: true)
    for (name, out) in [("bun", "1.4.4"), ("tmux", "tmux 3.5a")] {
      FileManager.default.createFile(atPath: helpers + "/" + name, contents: Data("#!/bin/sh\necho '\(out)'\n".utf8), attributes: [.posixPermissions: 0o755])
    }
    let dir = BundledTools.resolve(bundlePath: home + "/Applications/Talos.app")
    let env = LoginShellEnv.build(shellEnv: ["PATH": "/usr/bin:/bin"], overrides: [:], bundledTools: dir, appBundle: nil)
    let path = try #require(env["PATH"])
    #expect(!path.contains("/opt/homebrew") && !path.contains("/usr/local"))
    for (name, out) in [("bun", "1.4.4"), ("tmux", "tmux 3.5a")] {
      let found = try #require(LoginShellEnv.which(name, path: path, isExecutable: FileManager.default.isExecutableFile), "\(name)")
      #expect(found == helpers + "/" + name)
      let p = Process()
      p.executableURL = URL(fileURLWithPath: found)
      p.environment = ["PATH": path]
      let pipe = Pipe()
      p.standardOutput = pipe
      try p.run()
      p.waitUntilExit()
      #expect(String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines) == out)
    }
  }
}
