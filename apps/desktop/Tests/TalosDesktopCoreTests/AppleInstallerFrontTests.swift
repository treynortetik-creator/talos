import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("Where the app runs from")
struct AppLocationTests {
  let id = "8A0F1C52-6D2B-4F0E-9B1E-3F5A7C9D2E10"

  @Test func aTranslocatedCopyIsOffered() {
    let p = "/private/var/folders/xy/abc123/T/AppTranslocation/\(id)/d/Talos.app"
    #expect(AutoUpdate.isTranslocated(p))
    #expect(AppLocation.moveReason(bundlePath: p, home: "/home/alex", isRelease: true) != nil)
  }

  @Test func onlyTheOwnersApplicationsFolderIsARightPlaceAndSystemApplicationsNeedsAMove() {
    for p in ["/home/alex/Applications/Talos.app", "/home/alex/Applications/Utilities/Talos.app"] {
      #expect(AppLocation.moveReason(bundlePath: p, home: "/home/alex", isRelease: true) == nil, Comment(rawValue: p))
    }
    #expect(AppLocation.moveReason(bundlePath: "/Applications/Talos.app", home: "/home/alex", isRelease: true) == .systemApplications, "the updater refuses /Applications")
    #expect(AppLocation.moveReason(bundlePath: "/Applications/Utilities/Talos.app", home: "/home/alex", isRelease: true) == .systemApplications)
    #expect(AppLocation.moveReason(bundlePath: "/home/alex/Downloads/Talos.app", home: "/home/alex", isRelease: true) == .elsewhere)
    #expect(AppLocation.moveReason(bundlePath: "/home/alex/ApplicationsOld/Talos.app", home: "/home/alex", isRelease: true) != nil, "a folder that only starts with the same word")
    #expect(AppLocation.moveReason(bundlePath: "/home/node/Applications/Talos.app", home: "/home/alex", isRelease: true) != nil, "another person's Applications folder is not mine")
  }
}
