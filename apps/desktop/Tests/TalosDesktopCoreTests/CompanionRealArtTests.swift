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
  static let dir = URL(fileURLWithPath: companionResourcesDir, isDirectory: true)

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

  // MARK: the idle antics

  func manifest() throws -> CompanionAtlas {
    try CompanionAtlas.decode(try #require(FileManager.default.contents(atPath: Self.dir.path + "/companion.json"))).get()
  }

  func opaquePixels(_ img: CGImage) -> Int {
    let w = img.width, h = img.height
    var px = [UInt8](repeating: 0, count: w * h * 4)
    let ctx = CGContext(data: &px, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
    var n = 0
    for i in stride(from: 3, to: px.count, by: 4) where px[i] > 200 { n += 1 }
    return n
  }

  // MARK: the idle life loops (the `talos-loops` sheet)

  static let loopClips = ["idle-loop", "idle-look", "needs-loop", "needs-beckon", "needs-tap"]

  /// The pixels of one cell of a shipped sheet at 2x, as RGBA bytes.
  func cellPixels(sheetFile: String, columns: Int, rows: Int, col: Int, row: Int) throws -> [UInt8] {
    let url = Self.dir.appendingPathComponent(sheetFile)
    let src = try #require(CGImageSourceCreateWithURL(url as CFURL, nil))
    let img = try #require(CGImageSourceCreateImageAtIndex(src, 0, nil))
    let w = img.width / columns, h = img.height / rows
    let cell = try #require(img.cropping(to: CGRect(x: col * w, y: row * h, width: w, height: h)))
    var bytes = [UInt8](repeating: 0, count: w * h * 4)
    let ctx = try #require(
      CGContext(data: &bytes, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
    ctx.draw(cell, in: CGRect(x: 0, y: 0, width: w, height: h))
    return bytes
  }

  func pixels(_ img: CGImage) -> [UInt8] {
    let w = img.width, h = img.height
    var px = [UInt8](repeating: 0, count: w * h * 4)
    let ctx = CGContext(data: &px, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
    return px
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
