import AppKit
import SwiftUI
import TalosDesktopCore
import TalosSupervisor

/// "Sign in to Claude again": the window a login card's button (the Mac popup, or the phone card) and the menu item open. It is the same
/// sign-in as the setup window's step (`SignInClaudePanel`: the browser link, Copy link, the code box whose value `ClaudeLoginSession`
/// types, then Return as a write of its own), run by the one `ClaudeSignInCoordinator`, so a second window finds the same login and never
/// starts another. No terminal. When Claude says it is signed in, `onSignedIn` runs (Main starts again if it was waiting on this) and the
/// window closes: the card listens through its own `SignInDoneWatcher`, which the setup window's `onChange` slot cannot take away.
///
/// A login is started only by the owner: `startNow` is true for his click (the popup button, the menu item). From a needs-you event the
/// window is only put on screen, without activating the app or taking the keyboard.
@MainActor
final class SignInCardController {
  static let shared = SignInCardController()
  private var window: NSWindow?
  private let ob = OnboardingModel()
  private var watcher: SignInDoneWatcher?
  fileprivate var startWhenReady = false
  private var signedInAt: ContinuousClock.Instant?

  func show(config: DesktopConfig, startNow: Bool, needed: Bool, onSignedIn: @escaping @MainActor () -> Void) {
    // The helper can say "signed out" for about 15 seconds after a sign-in that worked: until then only Claude's own answer counts.
    let needed = needed && !(signedInAt.map { $0.duration(to: .now) < .seconds(20) } ?? false)
    startWhenReady = startWhenReady || startNow
    ob.signInNeeded = needed
    if needed { ClaudeSignInCoordinator.shared.reset() }  // an earlier success is not this sign-in (a running one is left alone)
    ob.refresh(config: config, setupDone: true)
    if window == nil {
      let w = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 460, height: 300), styleMask: [.titled, .closable], backing: .buffered, defer: false)
      w.title = "Sign in to Claude"
      w.isReleasedWhenClosed = false
      w.contentView = NSHostingView(rootView: SignInCardView(ob: ob, card: self))
      w.center()
      window = w
    }
    if startNow {
      NSApp.activate(ignoringOtherApps: true)
      window?.makeKeyAndOrderFront(nil)
    } else {
      window?.orderFront(nil)  // on screen, not key, app not activated: the owner clicks into it
    }
    watcher?.stop()
    watcher = SignInDoneWatcher { [weak self] in
      Task { @MainActor in
        self?.startWhenReady = false
        if ClaudeSignInCoordinator.shared.state == .finished(.signedIn) { self?.signedInAt = .now }
        self?.window?.close()
        onSignedIn()
      }
    }
  }
}

/// The card: a plain sentence, then the panel the setup window uses. The login starts by itself only when the owner's click opened the card.
struct SignInCardView: View {
  @ObservedObject var ob: OnboardingModel
  let card: SignInCardController

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      // while a check runs, the last answer may be old
      if let sentence = ClaudeSignInPlan.cardSentence(authSignedIn: ob.checking ? nil : ob.auth, needed: ob.signInNeeded) {
        Text(sentence).fixedSize(horizontal: false, vertical: true)
      }
      SignInClaudePanel(ob: ob)
      Spacer(minLength: 0)
    }
    .padding(16)
    .frame(width: 460, height: 300, alignment: .topLeading)
    // The owner's click waits for the setup check that `show` began, and is used when it ENDS: the path it finds may be the one the card
    // already had (the app opened the card by itself and located Claude), and a change of path is no trigger for that.
    .onChange(of: ob.checking) { _, checking in
      guard !checking, card.startWhenReady else { return }
      switch ClaudeSignInPlan.cardStart(
        claudePath: ob.found?.claude?.path, signedIn: ob.auth, running: ClaudeSignInCoordinator.shared.isRunning,
        needed: ob.signInNeeded)
      {
      case .start(let claude):
        card.startWhenReady = false
        ClaudeSignInCoordinator.shared.start(claude: claude, env: ob.loginEnv, needed: ob.signInNeeded)
      case .drop: card.startWhenReady = false
      case .keepWaiting: break
      }
    }
  }
}
