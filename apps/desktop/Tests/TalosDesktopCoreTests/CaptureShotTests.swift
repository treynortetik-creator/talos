import CoreGraphics
import Foundation
import ImageIO
import Testing

@testable import TalosDesktopCore
import TalosTestSupport

private func png(_ width: Int, _ height: Int) throws -> Data {
  let bytes = [UInt8](repeating: 128, count: width * height * 4)
  let space = try #require(CGColorSpace(name: CGColorSpace.sRGB))
  let provider = try #require(CGDataProvider(data: Data(bytes) as CFData))
  let image = try #require(
    CGImage(
      width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: width * 4, space: space,
      bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue), provider: provider, decode: nil,
      shouldInterpolate: false, intent: .defaultIntent))
  let out = NSMutableData()
  let dest = try #require(CGImageDestinationCreateWithData(out as CFMutableData, "public.png" as CFString, 1, nil))
  CGImageDestinationAddImage(dest, image, nil)
  #expect(CGImageDestinationFinalize(dest))
  return out as Data
}

@MainActor
private final class FakeHost: CaptureHost {
  var page = CapturePage.ready
  var delivers = true
  var delivered: [NativeToWeb] = []
  var told: [String] = []
  var reveals = 0
  var permissionAsks = 0
  func capturePage() -> CapturePage { page }
  func revealPage() { reveals += 1 }
  func deliverCapture(_ m: NativeToWeb) -> Bool {
    delivered.append(m)
    return delivers
  }
  func askForScreenRecording() { permissionAsks += 1 }
  func tell(_ problem: String) { told.append(problem) }

  var req: String? { if case .captureDrop(let r, _, _, _, _)? = delivered.last { return r } else { return nil } }
}

private final class FakePicker: RegionPicking, @unchecked Sendable {
  var answer: RegionPick
  var during: (@MainActor @Sendable () async -> Void)?
  init(_ answer: RegionPick) { self.answer = answer }
  func pick() async -> RegionPick {
    await during?()
    return answer
  }
}

@MainActor
@Suite("Screenshot hotkey: from the press to the thread")
struct CaptureFlowTests {
  private func flow(
    _ host: FakeHost, _ picker: FakePicker, screen: Bool = true, limit: Duration = .seconds(3600)
  ) -> CaptureFlow {
    CaptureFlow(host: host, permissions: FlipPermissions(screen: screen, ax: false), picker: picker, ackLimit: limit)
  }

  @Test func theRegionGoesToThePageForTheLastUsedThreadAndTheWindowComesUp() async throws {
    let host = FakeHost()
    let picker = FakePicker(.image(try png(40, 30)))
    let f = flow(host, picker)
    await f.press()
    #expect(host.reveals == 1 && host.told.isEmpty)
    let m = try #require(host.delivered.first)
    #expect(host.delivered.count == 1)
    #expect(NativeToWeb.validated(m) == m)
    let o = m.object
    #expect(o["type"] as? String == "capture_drop")
    #expect(o["thread_id"] is NSNull, "the page picks the thread last on screen")
    #expect(o["mime"] as? String == "image/png" && o["mode"] as? String == "region")
    #expect(o["width"] as? Int == 40 && o["height"] as? Int == 30)
    let text = try #require(o["data_b64"] as? String)
    let data = try #require(Data(base64Encoded: text))
    #expect(data.starts(with: [0x89, 0x50, 0x4e, 0x47]))
    f.acknowledged(req: try #require(host.req), ok: true, reason: nil)
    f.pageWentAway(); #expect(host.told.isEmpty, "nothing is waiting any more")
  }

  @Test func aSignOutWhileThePickerIsUpKeepsThePictureOut() async throws {
    let host = FakeHost()
    let picker = FakePicker(.image(try png(4, 4)))
    picker.during = { host.page = .signedOut }
    await flow(host, picker).press()
    #expect(host.delivered.isEmpty)
  }
}
