import CoreGraphics
import Foundation
import ImageIO
import Testing

@testable import TalosDesktopCore
import TalosTestSupport

/// A noisy picture, so its PNG does not compress away.
private func png(_ width: Int, _ height: Int, noise: Bool = false) throws -> Data {
  var bytes = [UInt8](repeating: 128, count: width * height * 4)
  if noise {
    var g = SystemRandomNumberGenerator()
    bytes.withUnsafeMutableBytes { b in
      for i in stride(from: 0, to: b.count - 7, by: 8) { b.storeBytes(of: g.next() as UInt64, toByteOffset: i, as: UInt64.self) }
    }
  }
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

@Suite("Screenshot hotkey: the shortcut")
struct ScreenshotShortcutTests {
  @Test func theDefaultIsControlOptionCommandSAndDoesNotClashWithTheQuickMessage() throws {
    #expect(DesktopConfig.defaults.hotkeys.capture == "ctrl+opt+cmd+s")
    let capture = try HotkeySpec.parse(DesktopConfig.defaults.hotkeys.capture)
    #expect(capture.display == "⌃⌥⌘S")
    let compose = try HotkeySpec.parse(DesktopConfig.defaults.hotkeys.compose)
    #expect(capture != compose)
    // an agent's screen tools already refuse to press it
    #expect(ScreenKeyGuard.isGlobal(ScreenKeyGuard.combo(carbonKey: capture.keyCode, carbonModifiers: capture.modifiers)))
  }

  @Test func aFileFromBeforeTheShortcutExistedReadsTheDefaultAndAChangeIsSaved() throws {
    let old = try DesktopConfig.decode(Data(#"{"v":1,"hotkeys":{"compose":"ctrl+opt+j"}}"#.utf8))
    #expect(old.hotkeys.compose == "ctrl+opt+j" && old.hotkeys.capture == "ctrl+opt+cmd+s")
    var c = old
    c.hotkeys.capture = "ctrl+shift+cmd+k"
    #expect(try DesktopConfig.decode(c.encoded()).hotkeys.capture == "ctrl+shift+cmd+k")
    // a value of the wrong type costs this one shortcut, not the file
    let bad = try DesktopConfig.decode(Data(#"{"v":1,"hotkeys":{"compose":"ctrl+opt+j","capture":7}}"#.utf8))
    #expect(bad.hotkeys.compose == "ctrl+opt+j" && bad.hotkeys.capture == "ctrl+opt+cmd+s")
  }

  @Test func aChangeMadeBeforeSetupIsHeldAndJoinsTheFile() {
    let store = MemoryStore()
    store.setString("ctrl+shift+cmd+k", forKey: PreSetup.captureHotkeyKey)
    #expect(PreSetup.startupConfig(file: nil, store: store).hotkeys.capture == "ctrl+shift+cmd+k")
    PreSetup.record(.defaults, in: store)  // another setting changed before setup: the shortcut stays held
    #expect(PreSetup.merged(into: .defaults, store: store).hotkeys.capture == "ctrl+shift+cmd+k")
    PreSetup.finish(store: store, fileExists: true)
    #expect(store.string(forKey: PreSetup.captureHotkeyKey) == nil)
  }

  @Test func theOtherTalosShortcutIsRefusedInPlainWords() throws {
    let s = try HotkeySpec.parse("ctrl+opt+cmd+s")
    let other = try HotkeySpec.parse("ctrl+opt+space")
    #expect(HotkeyClash.line(s, others: [(.compose, other)], keepsOld: true) == nil)
    #expect(
      HotkeyClash.line(s, others: [(.compose, s)], keepsOld: true)
        == "⌃⌥⌘S is already your Quick message shortcut. Your previous shortcut still works.")
    #expect(
      HotkeyClash.line(s, others: [(.capture, s)], keepsOld: false)
        == "⌃⌥⌘S is already your Screenshot shortcut. Pick another one.")
  }
}

@Suite("Screenshot hotkey: the picture")
struct CaptureImageTests {
  @Test func aLargePictureIsScaledToThePagesLongestEdge() throws {
    let out = try #require(CaptureImage.fit(png(5120, 1000)))
    #expect(out.width == 2560 && out.height == 500)
  }

  @Test func aSmallPictureKeepsItsSize() throws {
    let out = try #require(CaptureImage.fit(png(40, 30)))
    #expect(out.width == 40 && out.height == 30)
  }

  @Test func aPictureStillOverEightMegabytesIsScaledFurther() throws {
    let big = try png(2560, 1600, noise: true)
    #expect(big.count > CaptureImage.maxBytes)
    let out = try #require(CaptureImage.fit(big))
    #expect(out.data.count <= CaptureImage.maxBytes && out.width < 2560 && out.width > 1000)
  }

  @Test func bytesThatAreNoPictureAreRefused() {
    #expect(CaptureImage.fit(Data("not a picture".utf8)) == nil)
    #expect(CaptureImage.fit(Data()) == nil)
  }
}

// MARK: the picker

@Suite("Screenshot hotkey: the macOS picker")
struct SystemRegionPickerTests {
  /// A stand-in for /usr/sbin/screencapture: a script that gets the same arguments (the file is the last one).
  private func picker(_ body: String, limit: Double = 60) throws -> (SystemRegionPicker, URL) {
    let dir = URL(fileURLWithPath: TestTemp.base + "shot-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let tool = dir.appendingPathComponent("tool.sh")
    try Data("#!/bin/sh\necho \"$@\" > '\(dir.path)/args'\nfor out; do :; done\n\(body)\n".utf8).write(to: tool)
    try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: tool.path)
    return (SystemRegionPicker(tool: tool.path, limit: limit), dir)
  }

  @Test func theRegionPickedComesBackAndTheFileIsRemoved() async throws {
    let (p, dir) = try picker("printf picture > \"$out\"")
    #expect(await p.pick() == .image(Data("picture".utf8)))
    let args = try String(contentsOf: dir.appendingPathComponent("args"), encoding: .utf8).split(separator: " ").map(String.init)
    #expect(args.contains("-i"), "the owner chooses the region")
    let out = try #require(args.last).trimmingCharacters(in: .whitespacesAndNewlines)
    #expect(!FileManager.default.fileExists(atPath: out))
    #expect(!FileManager.default.fileExists(atPath: (out as NSString).deletingLastPathComponent))
  }

  @Test(arguments: [0, 1]) func escWritesNoFileAndSaysNothing(status: Int) async throws {
    let (p, _) = try picker("exit \(status)")
    #expect(await p.pick() == .cancelled)
  }

  @Test func anErrorIsAFailureNotACancel() async throws {
    let (p, _) = try picker("echo 'could not create image from rect' >&2; exit 1")
    #expect(await p.pick() == .failed("could not create image from rect"))
  }

  @Test func aToolThatCannotStartIsAFailure() async {
    let r = await SystemRegionPicker(tool: "/nonexistent/screencapture").pick()
    guard case .failed = r else {
      Issue.record("expected a failure, got \(r)")
      return
    }
  }

  @Test func aPickerThatNeverEndsIsStoppedSoTheHotkeyComesBack() async throws {
    let (p, _) = try picker("exec sleep 600", limit: 0.2)
    guard case .failed = await p.pick() else {
      Issue.record("a hung picker must end as a failure")
      return
    }
  }
}

// MARK: the flow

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
  private let lock = NSLock()
  private var _calls = 0
  var calls: Int { lock.withLock { _calls } }
  var answer: RegionPick
  var during: (@MainActor @Sendable () async -> Void)?
  init(_ answer: RegionPick) { self.answer = answer }
  func pick() async -> RegionPick {
    lock.withLock { _calls += 1 }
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
    #expect(picker.calls == 1 && host.reveals == 1 && host.told.isEmpty)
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
    #expect(host.told.isEmpty && f.waitingCount == 0)
  }

  @Test func escInThePickerDoesNothing() async {
    let host = FakeHost()
    await flow(host, FakePicker(.cancelled)).press()
    #expect(host.delivered.isEmpty && host.told.isEmpty && host.reveals == 0 && host.permissionAsks == 0)
  }

  @Test func withoutScreenRecordingThePressAsksForItAndNeverOpensThePicker() async throws {
    let host = FakeHost()
    let picker = FakePicker(.image(try png(4, 4)))
    let f = flow(host, picker, screen: false)
    await f.press()
    await f.press()  // never dead: every press asks again
    #expect(host.permissionAsks == 2 && picker.calls == 0 && host.delivered.isEmpty)
  }

  @Test func aPickerFailureIsSaid() async {
    let host = FakeHost()
    await flow(host, FakePicker(.failed("could not create image from rect"))).press()
    #expect(host.delivered.isEmpty)
    #expect(host.told == ["Talos couldn't take the screenshot: could not create image from rect"])
  }

  @Test(arguments: [CapturePage.noServer, .connecting, .unreachable, .signedOut, .tooOld])
  func aPageThatCannotTakeItIsSaidBeforeTheOwnerPicksAnything(page: CapturePage) async throws {
    let host = FakeHost()
    host.page = page
    let picker = FakePicker(.image(try png(4, 4)))
    await flow(host, picker).press()
    #expect(picker.calls == 0 && host.delivered.isEmpty)
    let line = try #require(page.problem)
    #expect(host.told == [line])
    #expect(host.reveals == (page == .noServer ? 0 : 1))
  }

  @Test func aSignOutWhileThePickerIsUpKeepsThePictureOutAndSaysSo() async throws {
    let host = FakeHost()
    let picker = FakePicker(.image(try png(4, 4)))
    picker.during = { host.page = .signedOut }
    await flow(host, picker).press()
    let line = try #require(CapturePage.signedOut.problem)
    #expect(host.delivered.isEmpty && host.told == [line])
  }

  @Test func aSecondPressWhileThePickerIsUpDoesNothing() async throws {
    let host = FakeHost()
    let picker = FakePicker(.cancelled)
    let f = flow(host, picker)
    picker.during = { await f.press() }
    await f.press()
    #expect(picker.calls == 1)
    picker.during = nil
    await f.press()  // and the next one works
    #expect(picker.calls == 2)
  }

  @Test(arguments: [
    ("not_signed_in", "Sign in to Talos first, then take the screenshot again."),
    ("bad_image", "Talos couldn't read that screenshot. Try it again."),
    ("no_thread", "Talos found no thread to put the screenshot in. Open a thread and try again."),
  ])
  func thePagesRefusalIsSaid(reason: String, line: String) async throws {
    let host = FakeHost()
    let f = flow(host, FakePicker(.image(try png(4, 4))))
    await f.press()
    f.acknowledged(req: try #require(host.req), ok: false, reason: reason)
    #expect(host.told == [line])
  }

  @Test func anAnswerForAnotherRequestIsIgnored() async throws {
    let host = FakeHost()
    let f = flow(host, FakePicker(.image(try png(4, 4))))
    await f.press()
    f.acknowledged(req: "somethingelse", ok: false, reason: "bad_image")
    #expect(host.told.isEmpty && f.waitingCount == 1)
    let req = try #require(host.req)
    f.acknowledged(req: req, ok: true, reason: nil)
    f.acknowledged(req: req, ok: false, reason: "bad_image")  // a repeat says nothing
    #expect(host.told.isEmpty)
  }

  @Test func eachCaptureHasItsOwnRequest() async throws {
    let host = FakeHost()
    let f = flow(host, FakePicker(.image(try png(4, 4))))
    await f.press()
    let first = try #require(host.req)
    await f.press()
    #expect(host.req != first && f.waitingCount == 2)
  }

  @Test func aPageThatNeverAnswersIsSaid() async throws {
    let host = FakeHost()
    let f = flow(host, FakePicker(.image(try png(4, 4))), limit: .milliseconds(1))
    await f.press()
    let clock = ContinuousClock()
    let until = clock.now + .seconds(15)
    while host.told.isEmpty && clock.now < until { await Task.yield() }
    #expect(host.told == [CaptureFlow.notTakenLine] && f.waitingCount == 0)
  }

  @Test func aPageThatGoesAwayBeforeAnsweringIsSaidOnce() async throws {
    let host = FakeHost()
    let f = flow(host, FakePicker(.image(try png(4, 4))))
    await f.press()
    await f.press()
    f.pageWentAway()
    f.pageWentAway()
    #expect(host.told == [CaptureFlow.notTakenLine] && f.waitingCount == 0)
  }

  @Test func aMessageThatCouldNotBeHandedOverIsSaid() async throws {
    let host = FakeHost()
    host.delivers = false
    let f = flow(host, FakePicker(.image(try png(4, 4))))
    await f.press()
    #expect(host.told == [CaptureFlow.notTakenLine] && f.waitingCount == 0)
  }
}

@Suite("Screenshot hotkey: the message to the page")
struct CaptureDropMessageTests {
  @Test func onlyAMessageThePageWouldAcceptLeaves() {
    func drop(req: String = "r1", thread: String? = nil, data: String = "iVBORw0KGgo=", width: Int = 10, height: Int = 10) -> NativeToWeb {
      .captureDrop(req: req, threadId: thread, dataB64: data, width: width, height: height)
    }
    #expect(drop().javascript() != nil && drop(thread: "general").javascript() != nil)
    let huge = String(repeating: "A", count: (CaptureImage.maxBytes + 2) / 3 * 4 + 4)
    for bad in [drop(req: "has space"), drop(thread: "All"), drop(data: ""), drop(data: huge), drop(width: 0), drop(height: 2561)] {
      #expect(bad.javascript() == nil)
    }
  }
}
