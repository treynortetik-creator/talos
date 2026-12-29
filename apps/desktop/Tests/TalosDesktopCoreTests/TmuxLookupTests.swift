import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("tmux lookup")
struct TmuxLookupTests {
  final class Home {
    let root: String
    init(_ rel: String?) throws {
      root = FileManager.default.temporaryDirectory.appendingPathComponent("tmux-lookup-\(UUID().uuidString)").path
      try FileManager.default.createDirectory(atPath: root, withIntermediateDirectories: true)
      if let rel {
        let p = root + "/" + rel
        try FileManager.default.createDirectory(
          atPath: (p as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        FileManager.default.createFile(atPath: p, contents: Data("#!/bin/sh\necho tmux 3.8\n".utf8))
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: p)
      }
    }
    func isExecutable(_ p: String) -> Bool { p.hasPrefix(root + "/") && FileManager.default.isExecutableFile(atPath: p) }
    deinit { try? FileManager.default.removeItem(atPath: root) }
  }

  @Test func aTmuxInLocalBinIsFoundWithTheBarePathOfAFinderLaunch() throws {
    let h = try Home(".local/bin/tmux")
    let found = TalosAppLocator.findTmux(envPath: "/usr/bin:/bin:/usr/sbin:/sbin", home: h.root, isExecutable: h.isExecutable)
    #expect(found == h.root + "/.local/bin/tmux")
  }
}
