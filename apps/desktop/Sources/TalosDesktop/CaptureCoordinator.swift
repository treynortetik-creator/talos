import AppKit
import Foundation
import TalosDesktopCore

/// The screenshot hotkey in the app: `CaptureFlow` holds the rules, this is its window, its prompt and its alert.
@MainActor
final class CaptureCoordinator: ObservableObject, CaptureHost {
  static let shared = CaptureCoordinator()

  /// A press found no Screen Recording permission: Privacy & access says why it opened.
  @Published private(set) var wantsScreenRecording = false
  /// Opens Settings → Privacy & access (`openWindow` is a SwiftUI value, so the app hands it over).
  var openAccess: (() -> Void)?
  private let web: WebController
  private let permissions: any ScreenPermissionProbe
  private let picker: any RegionPicking
  /// The existing grant: macOS's prompt, with Quit & Reopen watched for.
  var grant: () -> Void = {
    RelaunchGuard.shared.arm()  // macOS offers Quit & Reopen after a Screen Recording allow
    ScreenSetupShared.model.grant(.screenRecording)
  }
  lazy var reveal: () -> Void = { [web] in web.show() }
  var alert: (String) -> Void = { text in
    NSApp.activate(ignoringOtherApps: true)
    let a = NSAlert()
    a.messageText = "Screenshot not added"
    a.informativeText = text
    a.runModal()
  }
  private lazy var flow = CaptureFlow(host: self, permissions: permissions, picker: picker)

  init(
    web: WebController = .shared, permissions: any ScreenPermissionProbe = LiveScreenPermissions(),
    picker: any RegionPicking = SystemRegionPicker()
  ) {
    self.web = web
    self.permissions = permissions
    self.picker = picker
    web.onCaptureAck = { [weak self] req, ok, reason in self?.flow.acknowledged(req: req, ok: ok, reason: reason) }
    web.onPageGone = { [weak self] in self?.flow.pageWentAway() }
  }

  func press() { Task { await flow.press() } }

  /// The same press, for a test to await.
  func pressForTest() async { await flow.press() }

  func capturePage() -> CapturePage {
    guard web.hasRelay else { return .noServer }
    switch web.pageState {
    case .unreachable: return .unreachable
    case .loading: return .connecting
    default: break
    }
    guard web.pageReady else { return .connecting }
    guard web.signedIn else { return .signedOut }
    return web.pageFeatures.contains("capture-drop") ? .ready : .tooOld
  }

  func revealPage() { reveal() }

  func deliverCapture(_ m: NativeToWeb) -> Bool { web.deliver(m) }

  func askForScreenRecording() {
    wantsScreenRecording = true
    grant()
    openAccess?()
  }

  // after the flow is done with this answer: an alert holds the main thread
  func tell(_ problem: String) { DispatchQueue.main.async { [alert] in alert(problem) } }
}
