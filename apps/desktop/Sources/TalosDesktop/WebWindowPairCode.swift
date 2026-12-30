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
