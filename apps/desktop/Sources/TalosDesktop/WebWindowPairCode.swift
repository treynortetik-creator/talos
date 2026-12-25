import Foundation
import TalosDesktopCore

/// What the page's "Start again" does (`new_pair_code`): whoever owns the pairing window makes this Mac a fresh code. Set once at launch.
@MainActor
enum NewPairCodeRoute {
  static var asked: (() -> Void)?
}

extension WebController {
  /// The page ran out of road on the pairing screen (expired, said no, not confirmed in time) and the owner pressed Start again. Only a page
  /// that is not signed in is answered: a signed-in window has nothing to pair, and a page cannot make codes for a Mac that is set up.
  func newPairCodeAsked() {
    guard !signedIn else { return }
    NewPairCodeRoute.asked?()
  }
}

extension WebController {
  /// The page's requests that are answered outside `nativeMessage` (kept apart so that file stays small). Every case here is one of those
  /// `nativeMessage` hands over; a message that is not one of them does nothing.
  func routeShellMessage(_ m: WebToNative) {
    switch m {
    case .terminalResume(let id): terminalResume(id)
    case .pickFolder(let req, let start): pickFolder(req: req, start: start)
    case .droppedFolder(let req): droppedFolder(req: req)
    case .captureAck(let req, let ok, let reason): onCaptureAck?(req, ok, reason)
    case .newPairCode: newPairCodeAsked()
    case .controlsView(let rects): controlRects = rects; applyModal()
    default: break
    }
  }
}
