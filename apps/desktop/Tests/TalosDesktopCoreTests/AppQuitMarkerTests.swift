import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("The app's quit marker for the helper")
struct AppQuitMarkerTests {
  private func home() -> String {
    let h = NSTemporaryDirectory() + "talos-quitmarker-" + UUID().uuidString
    try? FileManager.default.createDirectory(atPath: h, withIntermediateDirectories: true)
    return h
  }

  @Test func aQuitWritesTheTimeTheHelperReadsAndAStartClearsIt() throws {
    let h = home()
    defer { try? FileManager.default.removeItem(atPath: h) }
    #expect(!FileManager.default.fileExists(atPath: AppQuitMarker.path(talosHome: h)))
    AppQuitMarker.write(talosHome: h, atMs: 1_800_000_000_123)
    let text = try String(contentsOfFile: AppQuitMarker.path(talosHome: h), encoding: .utf8)
    #expect(text == #"{"at":1800000000123}"#, "the bridge reads `at` as wall ms: \(text)")
    var info = stat()
    #expect(stat(AppQuitMarker.path(talosHome: h), &info) == 0 && info.st_mode & 0o777 == 0o600)
    AppQuitMarker.clear(talosHome: h)
    #expect(!FileManager.default.fileExists(atPath: AppQuitMarker.path(talosHome: h)))
    AppQuitMarker.clear(talosHome: h)  // nothing there: no trouble
  }

  @Test func aWriteThatFailsNeverThrowsIntoTheQuit() {
    struct Boom: Error {}
    AppQuitMarker.write(talosHome: home(), atMs: 1, write: { _, _ in throw Boom() })
  }
}
