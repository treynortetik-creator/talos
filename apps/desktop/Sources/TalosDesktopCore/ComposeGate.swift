import Foundation

/// Why the Quick message box cannot take a message yet, the line that says so, and the one button under it. With no server joined
/// there is no page to load, so the page's own state stays `loading` for ever: whether there is a server is asked first (#2348).
public enum ComposeGate: Equatable, Sendable, CaseIterable {
  case notSetUp, noServer, connecting, unreachable, signedOut

  /// nil: the owner can write. A page left over from a server this Mac no longer has does not count as signed in.
  /// `setUpNeeded`: setup is unfinished, and finishing it is the one thing to say. A window already signed in can still be written to.
  public static func resolve(setUpNeeded: Bool = false, hasServer: Bool, signedIn: Bool, page: PageState) -> ComposeGate? {
    if setUpNeeded, !(hasServer && signedIn) { return .notSetUp }
    if !hasServer { return .noServer }
    if signedIn { return nil }
    switch page {
    case .unreachable: return .unreachable
    case .loading: return .connecting
    case .signedIn, .signedOut: return .signedOut
    }
  }

  public var line: String {
    switch self {
    case .notSetUp: return "Finish setting up Talos first."
    case .noServer: return "This Mac hasn't joined a Talos server yet. Join one to send a quick message."
    case .connecting: return "Connecting to Talos\u{2026}"
    case .unreachable: return PageState.unreachableLine
    case .signedOut: return "Sign in first"
    }
  }

  public var button: String {
    switch self {
    case .notSetUp: return OnboardingCopy.menuSetUp
    case .noServer: return JoinCopy.settingsButton
    case .connecting, .unreachable, .signedOut: return "Open Talos"
    }
  }
}
