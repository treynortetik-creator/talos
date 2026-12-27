import Foundation
import Testing

@testable import TalosDesktopCore

/// How the first setup gets Talos's code, and whether it needs Apple's developer tools for it. `/usr/bin/git` on a Mac without them is
/// a stub that opens "install the command line developer tools"; the release's own source tarball needs no git at all.
@Suite("SourceRoute")
struct SourceRouteTests {
  @Test func onlyABuildWithoutTheTarballHashNeedsTheToolsAndAGitThatIsThereIsKept() {
    for git in [nil, "/opt/homebrew/bin/git"] as [String?] {
      let ours = SourceRoute.decide(expectedSourceSHA256: String(repeating: "a", count: 64), safeGit: git)
      #expect(ours == .archive(git: git) && !ours.needsDeveloperTools)
      let none = SourceRoute.decide(expectedSourceSHA256: nil, safeGit: git)
      #expect(none == .clone && none.needsDeveloperTools)
    }
  }
}
