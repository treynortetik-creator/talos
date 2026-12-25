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

  @Test func theHelpersAreOnThePathTheInstallerGetsWhateverTheFolder() throws {
    let (home, app) = try fakeApp(in: "Applications")
    defer { try? FileManager.default.removeItem(atPath: home) }
    let dir = BundledTools.resolve(bundlePath: app)
    let env = LoginShellEnv.build(shellEnv: ["PATH": "/usr/bin:/bin"], overrides: [:], bundledTools: dir, appBundle: AppBundle.resolve(bundlePath: app))
    #expect(env["PATH"] == "/usr/bin:/bin:" + app + "/Contents/Helpers", "the app's own folder, last: a Mac's own tools still win")
    let bare = LoginShellEnv.build(shellEnv: ["PATH": "/usr/bin:/bin"], overrides: [:], bundledTools: dir, appBundle: nil)
    #expect(bare["PATH"] == env["PATH"], "the helpers are there with no app bundle handed over")
    // the install steps' own environment (no pnpm on the Mac: the bundled bun does the packages)
    let install = BundledTools.jsRuntimeEnv(env, isExecutable: { $0 == app + "/Contents/Helpers/bun" })
    #expect(install["TALOS_JS_RUNTIME"] == "bun")
    #expect(LoginShellEnv.which("bun", path: install["PATH"], isExecutable: { $0 == app + "/Contents/Helpers/bun" }) == app + "/Contents/Helpers/bun")
  }
}
