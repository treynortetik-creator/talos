import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("SourceRoute")
struct SourceRouteTests {
  @Test func freshReleasesUseOnlyTheArchiveEvenWithGit() {
    for git in [nil, "/opt/homebrew/bin/git"] as [String?] {
      let ours = SourceRoute.decide(expectedSourceSHA256: String(repeating: "a", count: 64), safeGit: git)
      #expect(ours == .archive(git: nil) && !ours.needsDeveloperTools)
      let none = SourceRoute.decide(expectedSourceSHA256: nil, safeGit: git)
      #expect(none == .clone && none.needsDeveloperTools)
    }
  }
}
