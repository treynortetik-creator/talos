import Foundation
import Testing

@testable import TalosDesktopCore

/// The mark the restore looks for on line 2 of `~/.local/bin/talos-app` is a copy of install.sh's `WRAPPER_MARK`; this reads the
/// script itself, so a changed mark on either side goes red here and not on an owner's Mac.
@Suite("talos-app wrapper mark")
struct TalosAppLocatorWrapperMarkTests {
  @Test func theMarkIsWhatTheInstallerWrites() throws {
    var root = URL(fileURLWithPath: #filePath)
    for _ in 0..<4 { root.deleteLastPathComponent() }  // file, TalosDesktopCoreTests, Tests, desktop: leaves apps
    let text = try String(contentsOf: root.appendingPathComponent("bridge/scripts/install.sh"), encoding: .utf8)
    let line = try #require(text.split(separator: "\n").first { $0.hasPrefix("WRAPPER_MARK=\"") })
    let value = String(line.dropFirst("WRAPPER_MARK=\"".count).prefix { $0 != "\"" })
    #expect(value == TalosAppLocator.installerWrapperMark)
  }
}
