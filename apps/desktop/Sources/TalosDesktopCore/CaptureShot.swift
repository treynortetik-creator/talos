import CoreGraphics
import Foundation
import ImageIO

/// The screenshot hotkey: the owner picks a region with macOS's own picker and the picture goes into a thread's message box as
/// a pending attachment (`capture_drop`, packages/protocol/src/native.ts). Nothing here sends a message. Every rule is in this
/// file and tested with fakes; the app supplies the window, the permission prompt and the alert (`CaptureCoordinator`).

/// Talos's global shortcuts. The raw value is the id Carbon hands back with a key press.
public enum HotkeySlot: UInt32, CaseIterable, Sendable {
  case compose = 1
  case capture = 2

  /// How the owner knows it.
  public var name: String {
    switch self {
    case .compose: return "Quick message"
    case .capture: return "Screenshot"
    }
  }
}

public enum HotkeyClash {
  /// Why `s` can't be taken: another Talos shortcut already uses it. nil when it is free. `keepsOld`: there is a previous
  /// shortcut that stays.
  public static func line(_ s: HotkeySpec, others: [(HotkeySlot, HotkeySpec)], keepsOld: Bool) -> String? {
    guard let holder = others.first(where: { $0.1 == s })?.0 else { return nil }
    return "\(s.display) is already your \(holder.name) shortcut. "
      + (keepsOld ? "Your previous shortcut still works." : "Pick another one.")
  }
}

/// A picture the page will accept: a PNG of at most 8 MB with a long edge of at most 2560 pixels.
public struct CaptureImage: Equatable, Sendable {
  public static let maxBytes = 8 * 1024 * 1024
  public static let maxEdge = 2560
  /// Below this the picture is not shrunk further.
  static let minEdge = 256

  public var data: Data
  public var width: Int
  public var height: Int

  /// `raw` (any picture ImageIO reads) scaled down, never up, until it fits. nil when it is no picture or cannot be made to fit.
  public static func fit(_ raw: Data) -> CaptureImage? {
    guard let source = CGImageSourceCreateWithData(raw as CFData, nil), let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
    else { return nil }
    var edge = min(maxEdge, max(image.width, image.height))
    while true {
      guard let png = try? ScreenPNG.encode(image, maxLongEdge: edge) else { return nil }
      if png.data.count <= maxBytes { return CaptureImage(data: png.data, width: png.width, height: png.height) }
      guard edge > minEdge else { return nil }
      edge = max(minEdge, edge * 4 / 5)
    }
  }
}

/// What the owner's pick gave.
public enum RegionPick: Equatable, Sendable {
  case image(Data)
  /// Esc: nothing is to happen.
  case cancelled
  /// The picker failed; the words say why.
  case failed(String)
}

public protocol RegionPicking: Sendable {
  func pick() async -> RegionPick
}

/// macOS's own region picker (`screencapture -i`: drag a region, Space for one window, Esc to cancel). It writes into a fresh
/// private folder that is removed as soon as the picture is read. macOS counts the capture as Talos's own, so it is Talos that
/// needs Screen Recording.
public struct SystemRegionPicker: RegionPicking {
  let tool: String
  /// A picker still up after this is stopped, so a stuck one cannot leave the hotkey dead.
  let limit: Double

  public init(tool: String = "/usr/sbin/screencapture", limit: Double = 300) {
    self.tool = tool
    self.limit = limit
  }

  public func pick() async -> RegionPick {
    await withCheckedContinuation { done in
      DispatchQueue.global(qos: .userInitiated).async { done.resume(returning: run()) }
    }
  }

  private func run() -> RegionPick {
    let fm = FileManager.default
    let dir = fm.temporaryDirectory.appendingPathComponent("talos-shot-" + UUID().uuidString)
    do { try fm.createDirectory(at: dir, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700]) } catch {
      return .failed(error.localizedDescription)
    }
    defer { try? fm.removeItem(at: dir) }
    let out = dir.appendingPathComponent("shot.png")
    let errors = dir.appendingPathComponent("errors.txt")
    fm.createFile(atPath: errors.path, contents: nil)
    let p = Process()
    p.executableURL = URL(fileURLWithPath: tool)
    // -i: the owner chooses; -o: a picked window comes without its shadow
    p.arguments = ["-i", "-o", "-t", "png", out.path]
    p.standardInput = FileHandle.nullDevice
    p.standardOutput = FileHandle.nullDevice
    p.standardError = (try? FileHandle(forWritingTo: errors)) ?? FileHandle.nullDevice
    let ended = DispatchSemaphore(value: 0)
    p.terminationHandler = { _ in ended.signal() }
    do { try p.run() } catch { return .failed(error.localizedDescription) }
    if ended.wait(timeout: .now() + limit) == .timedOut {
      p.terminate()
      if ended.wait(timeout: .now() + 2) == .timedOut {
        kill(p.processIdentifier, SIGKILL)
        ended.wait()
      }
      return .failed("the screenshot picker did not finish, so Talos closed it.")
    }
    if let data = fm.contents(atPath: out.path), !data.isEmpty { return .image(data) }
    // No file: Esc leaves nothing and says nothing. Anything said, or a crash, is a failure.
    let said = (fm.contents(atPath: errors.path).map { String(decoding: $0.prefix(500), as: UTF8.self) } ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    if !said.isEmpty { return .failed(String(said.prefix { !$0.isNewline })) }
    if p.terminationReason == .uncaughtSignal { return .failed("the screenshot picker stopped unexpectedly.") }
    return .cancelled
  }
}

/// Whether the Talos window can take a picture now.
public enum CapturePage: Equatable, Sendable {
  case noServer, connecting, unreachable, signedOut
  /// A page from a server that predates `capture_drop`.
  case tooOld
  case ready

  /// What to tell the owner; nil when it is ready.
  public var problem: String? {
    switch self {
    case .noServer: return MacSettingsText.noRelayYet
    case .connecting: return "Talos is still connecting. Try the screenshot again in a moment."
    case .unreachable: return PageState.unreachableLine
    case .signedOut: return "Sign in to Talos first, then take the screenshot again."
    case .tooOld: return "Your Talos server is out of date, so it can't take screenshots yet. Update it, then try again."
    case .ready: return nil
    }
  }
}

/// What the flow needs from the app.
@MainActor
public protocol CaptureHost: AnyObject {
  func capturePage() -> CapturePage
  /// Brings the Talos window forward.
  func revealPage()
  /// Hands the message to the page. False when nothing was handed over.
  func deliverCapture(_ m: NativeToWeb) -> Bool
  /// The existing Screen Recording grant: macOS's prompt and Talos's Privacy & access settings.
  func askForScreenRecording()
  func tell(_ problem: String)
}

/// One press of the screenshot hotkey, from the permission check to the page's answer.
@MainActor
public final class CaptureFlow {
  public nonisolated static let notTakenLine = "Talos didn't take the screenshot. Try it again."
  /// The page answers within 20 s (apps/web .../native/capture.ts); this waits longer.
  public nonisolated static let ackLimit: Duration = .seconds(30)

  private weak var host: (any CaptureHost)?
  private let permissions: any ScreenPermissionProbe
  private let picker: any RegionPicking
  private let limit: Duration
  private var picking = false
  /// Pictures handed to the page and not answered yet, each with its time limit.
  private var waiting: [String: Task<Void, Never>] = [:]
  public var waitingCount: Int { waiting.count }

  public init(host: any CaptureHost, permissions: any ScreenPermissionProbe, picker: any RegionPicking, ackLimit: Duration = CaptureFlow.ackLimit) {
    self.host = host
    self.permissions = permissions
    self.picker = picker
    limit = ackLimit
  }

  public func press() async {
    guard !picking, let host else { return }  // the picker is already up
    guard permissions.screenRecording() else { return host.askForScreenRecording() }
    // said before the owner picks anything: a pick that could go nowhere is wasted
    if refused(host) { return }
    picking = true
    defer { picking = false }
    let raw: Data
    switch await picker.pick() {
    case .cancelled: return
    case .failed(let why):
      PlainFailure.log("screenshot", why)
      return host.tell("Talos couldn\u{2019}t take the screenshot. Try again. \(PlainFailure.whereLine)")
    case .image(let data): raw = data
    }
    guard let shot = await Task.detached(operation: { CaptureImage.fit(raw) }).value else {
      return host.tell("Talos couldn't read that screenshot. Try it again.")
    }
    if refused(host) { return }  // signed out or reloaded while the picker was up
    let req = "shot-" + UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(20)
    // no thread: the page takes the one last on screen
    let message = NativeToWeb.captureDrop(
      req: req, threadId: nil, dataB64: shot.data.base64EncodedString(), width: shot.width, height: shot.height)
    host.revealPage()
    let limit = limit
    waiting[req] = Task { [weak self] in
      try? await Task.sleep(for: limit)
      if !Task.isCancelled { self?.finish(req, problem: Self.notTakenLine) }
    }
    if !host.deliverCapture(message) { finish(req, problem: Self.notTakenLine) }
  }

  /// The page's `capture_ack`. An answer for a request that is not waiting says nothing.
  public func acknowledged(req: String, ok: Bool, reason: String?) {
    var problem: String?
    if !ok {
      switch reason {
      case "not_signed_in": problem = CapturePage.signedOut.problem
      case "bad_image": problem = "Talos couldn't read that screenshot. Try it again."
      case "no_thread": problem = "Talos found no thread to put the screenshot in. Open a thread and try again."
      default: problem = Self.notTakenLine
      }
    }
    finish(req, problem: problem)
  }

  /// The document that was asked is gone: nothing will answer.
  public func pageWentAway() {
    guard !waiting.isEmpty else { return }
    for t in waiting.values { t.cancel() }
    waiting = [:]
    host?.tell(Self.notTakenLine)
  }

  private func finish(_ req: String, problem: String?) {
    guard let timer = waiting.removeValue(forKey: req) else { return }
    timer.cancel()
    if let problem { host?.tell(problem) }
  }

  private func refused(_ host: any CaptureHost) -> Bool {
    let page = host.capturePage()
    guard let problem = page.problem else { return false }
    if page != .noServer { host.revealPage() }
    host.tell(problem)
    return true
  }
}
