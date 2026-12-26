import Foundation
import Testing

@testable import TalosDesktopCore

/// How the first setup gets Talos's code, and whether it needs Apple's developer tools for it. `/usr/bin/git` on a Mac without them is
/// a stub that opens "install the command line developer tools"; the release's own source tarball needs no git at all.
@Suite("SourceRoute")
struct SourceRouteTests {
  let sha = String(repeating: "a", count: 64)

  @Test func aReleaseWithItsTarballHashNeedsNoGitAndNoDeveloperTools() {
    let r = SourceRoute.decide(expectedSourceSHA256: sha, safeGit: nil)
    #expect(r == .archive(git: nil))
    #expect(!r.needsDeveloperTools)
  }

  @Test func aGitThatIsAlreadyThereAndNotAStubStillGivesTheUpdaterItsCheckout() {
    let r = SourceRoute.decide(expectedSourceSHA256: sha, safeGit: "/opt/homebrew/bin/git")
    #expect(r == .archive(git: "/opt/homebrew/bin/git"))
    #expect(!r.needsDeveloperTools, "never asked for: it is there")
  }

  @Test func aBuildWithoutTheTarballHashClonesAndSoNeedsTheToolsForGit() {
    for g in [nil, "/usr/bin/git"] as [String?] {
      let r = SourceRoute.decide(expectedSourceSHA256: nil, safeGit: g)
      #expect(r == .clone)
      #expect(r.needsDeveloperTools)
    }
  }
}
