import CoreGraphics
import Foundation
import ImageIO
import Testing

@testable import TalosDesktopCore
import TalosTestSupport

/// The real bundled art (Resources/companion), not the fixtures. The first failure here was a manifest that said the ember
/// sheet was one cell wide while the file was eleven: every load came back "corrupt" and the owner saw the app icon on an
/// orange square. Nothing here skips: if the files are missing, these fail.
@MainActor
@Suite("Companion real art")
struct CompanionRealArtTests {
  static let dir = URL(fileURLWithPath: #filePath).appendingPathComponent("../../../Resources/companion", isDirectory: true).standardized

  @Test(arguments: [1, 2], [false, true])
  func theRealArtLoadsThroughLoadedAtlas(scale: Int, mini: Bool) {
    switch LoadedAtlas.load(directory: Self.dir, scale: scale, mini: mini) {
    case .success(let a):
      let sheets: [CompanionAtlas.Sheet] = mini ? [.mini, .miniEmber] : [.talos, .ember, .talosExt, .talosLife, .talosLoops]
      for s in sheets { #expect(a.image(s) != nil, "\(s.fileName(scale: scale)) did not load") }
    case .failure(let e):
      Issue.record("real art failed at \(scale)x mini \(mini): \(e)")
    }
  }

  /// Runs from scripts/ci.sh against the packed app (`TALOS_BUILT_APP=<path to Talos.app>`): the art inside the bundle loads.
  @Test(.enabled(if: ProcessInfo.processInfo.environment["TALOS_BUILT_APP"] != nil))
  func BuiltAppArtLoads() throws {
    let app = try #require(ProcessInfo.processInfo.environment["TALOS_BUILT_APP"])
    let dir = URL(fileURLWithPath: app).appendingPathComponent("Contents/Resources/companion", isDirectory: true)
    for (scale, mini) in [(1, false), (1, true), (2, false), (2, true)] {
      let r = LoadedAtlas.load(directory: dir, scale: scale, mini: mini)  // the standard load decodes talos-ext too
      #expect(r.failureValue == nil, "packed app art at \(scale)x mini \(mini): \(String(describing: r.failureValue))")
    }
  }
}

extension Result {
  fileprivate var failureValue: Failure? {
    if case .failure(let e) = self { return e }
    return nil
  }

}
