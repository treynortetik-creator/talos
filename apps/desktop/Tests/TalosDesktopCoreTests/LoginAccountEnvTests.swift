import Foundation
import Testing

@testable import TalosDesktopCore

/// #1567: an app started from a sudo or su shell inherits the other account's USER and LOGNAME. Claude Code finds its sign-in by
/// `$USER` (the keychain item's account), so with the wrong name it reads as "not signed in". The agent's environment names the
/// account the app runs as; only a desktop.json value set on purpose replaces it.
@Suite("LoginAccountEnv")
struct LoginAccountEnvTests {
  let realAccount = String(cString: getpwuid(getuid())!.pointee.pw_name)
  let inherited = ["PATH": "/usr/bin:/bin", "HOME": "/home/alex", "USER": "someone-else", "LOGNAME": "someone-else"]

  @Test func anInheritedUserOfAnotherAccountNamesTheAccountTheAppRunsAs() {
    let env = LoginShellEnv.build(shellEnv: inherited, overrides: [:])
    #expect(env["USER"] == realAccount)
    #expect(env["LOGNAME"] == realAccount)
  }

  @Test func aShellWithNoUserStillNamesTheAccount() {
    let env = LoginShellEnv.build(shellEnv: ["PATH": "/usr/bin:/bin"], overrides: [:])
    #expect(env["USER"] == realAccount)
    #expect(env["LOGNAME"] == realAccount)
  }

  @Test func aDesktopJsonValueSetOnPurposeStillWins() {
    let env = LoginShellEnv.build(shellEnv: inherited, overrides: ["USER": "chosen", "LOGNAME": "chosen"])
    #expect(env["USER"] == "chosen")
    #expect(env["LOGNAME"] == "chosen")
  }
}
