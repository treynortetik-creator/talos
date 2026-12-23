import Foundation
import Testing

@testable import TalosDesktopCore

/// TALOS_APP_BUNDLE: the Mac tells the agent it starts where the app is installed, and the live bridge (the only writer of
/// status.json) copies it there as `app_path` for `talos-app facts`. It is a runtime variable: it must never reach what the owner
/// confirmed (desktop.json) nor a thread session's launch hash.
@Suite("AppBundleEnv")
struct AppBundleEnvTests {
  let shell = ["PATH": "/usr/bin:/bin", "HOME": "/home/alex"]

  @Test func buildSetsItForAnAppAndNeverOtherwise() {
    let with = LoginShellEnv.build(shellEnv: shell, overrides: [:], appBundle: "/home/alex/Applications/Talos.app")
    #expect(with["TALOS_APP_BUNDLE"] == "/home/alex/Applications/Talos.app")
    #expect(LoginShellEnv.build(shellEnv: shell, overrides: [:], appBundle: nil)["TALOS_APP_BUNDLE"] == nil)
  }

  @Test func aValueFromTheShellOrDesktopJsonNeverStandsInForTheApp() {
    let forged = ["TALOS_APP_BUNDLE": "/home/alex/Evil.app"]
    // not an app run (Linux, a dev build): a leftover from the login shell or the file is dropped, so no stale path is announced
    #expect(LoginShellEnv.build(shellEnv: shell.merging(forged) { a, _ in a }, overrides: forged, appBundle: nil)["TALOS_APP_BUNDLE"] == nil)
    // an app run: the app's own folder wins over both
    let env = LoginShellEnv.build(shellEnv: shell.merging(forged) { a, _ in a }, overrides: forged, appBundle: "/Applications/Talos.app")
    #expect(env["TALOS_APP_BUNDLE"] == "/Applications/Talos.app")
  }

}
