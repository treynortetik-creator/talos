import Foundation

/// The Sign in to Claude step (`claude auth login`, then `claude auth status` until it says signed in). Pure: what each outcome
/// says and what the buttons do. The process work is `ClaudeSignIn` in TalosSupervisor. Nothing the CLI prints is ever kept or
/// shown: the only facts used are "status exited 0" and "login exited".
public enum ClaudeSignInPlan {
  /// How long the poll waits for the owner to finish in the browser.
  public static let defaultLimit: Double = 300
  public static let defaultInterval: Double = 2
  /// One `claude auth status` call.
  public static let statusTimeout: Double = 10

  public enum Check: Equatable, Sendable {
    case signedIn
    case notSignedIn
    /// The call timed out or could not run: not the same as signed out.
    case unknown
  }

  public enum Outcome: Equatable, Sendable {
    case alreadySignedIn
    case signedIn
    case cancelled
    case timedOut
    /// `claude auth login` ended and status still says not signed in.
    case loginEndedNotSignedIn
    case couldNotRun
    /// Status never answered (every call timed out) for the whole wait.
    case statusUnknown
    case noClaude

    public var isSuccess: Bool { self == .alreadySignedIn || self == .signedIn }

    /// What the step says. Retry is offered for every outcome that is not a success.
    public var message: String {
      switch self {
      case .alreadySignedIn: return OnboardingText.signInAlready
      case .signedIn: return OnboardingText.signInAlready
      case .cancelled: return OnboardingText.signInCancelled
      case .timedOut: return OnboardingText.signInTimedOut
      case .loginEndedNotSignedIn: return OnboardingText.signInEnded
      case .couldNotRun: return OnboardingText.signInCouldNotRun
      case .statusUnknown: return OnboardingText.signInUnknown
      case .noClaude: return OnboardingText.signInNoClaude
      }
    }
  }

  /// `claude auth status` exited with `status` (nil = it did not run), or timed out.
  public static func check(status: Int32?, timedOut: Bool, json: Data = Data()) -> Check {
    if timedOut || status == nil { return .unknown }
    // `auth status --json` says {"loggedIn": true|false}. Only that one boolean is read; nothing else in the output is kept.
    if let o = (try? JSONSerialization.jsonObject(with: json)) as? [String: Any], let yes = o["loggedIn"] as? Bool {
      return yes && status == 0 ? .signedIn : .notSignedIn
    }
    return status == 0 ? .signedIn : .notSignedIn
  }

  /// Whether the Sign in button shows: not when Claude is signed in (the last check, or a sign-in that just worked), and not while
  /// a sign-in is running. `needed`: the agent was seen signed out, so a "signed in" check does not count.
  public static func showsButton(authSignedIn: Bool?, outcome: Outcome?, running: Bool, needed: Bool = false) -> Bool {
    if running || (authSignedIn == true && !needed) { return false }
    if let outcome { return !outcome.isSuccess }
    return true
  }

  /// The first sentence of the sign-in card. It says "signed out" only when the check says so or the agent was seen signed out
  /// (`needed`), and nothing while that isn't known (#1818).
  public static func cardSentence(authSignedIn: Bool?, needed: Bool) -> String? {
    if needed || authSignedIn == false { return OnboardingText.signInAgainSentence }
    return authSignedIn == true ? OnboardingText.signInNotNeededSentence : nil
  }

  /// A kept outcome the latest definite check contradicts (a success, then signed out; a failure, then signed in): it is dropped so
  /// the panel shows what the check says.
  public static func isStale(outcome: Outcome?, authSignedIn: Bool?) -> Bool {
    guard let outcome, let auth = authSignedIn else { return false }
    return outcome.isSuccess != auth
  }

  /// What the sign-in card does when a refresh of the setup check ends and the owner's click is waiting for it (`startWhenReady`).
  public enum CardStart: Equatable, Sendable {
    /// Start the login now, with this Claude.
    case start(claude: String)
    /// Claude is not found yet: the click stays waiting for a later refresh.
    case keepWaiting
    /// Nothing to start (already signed in, or a login already running): the click is used up.
    case drop
  }

  /// Called when a refresh ends. Signed in already, or a login running: nothing to start, and the click is used up. A status that could
  /// not be read is not "signed in". No Claude found yet: the click waits for the next refresh. `needed` as in `showsButton`.
  public static func cardStart(claudePath: String?, signedIn: Bool?, running: Bool, needed: Bool = false) -> CardStart {
    if running || (signedIn == true && !needed) { return .drop }
    guard let claudePath else { return .keepWaiting }
    return .start(claude: claudePath)
  }

  /// What the poll ends with when the time is up: a status that never answered is its own message.
  public static func timeoutOutcome(everAnswered: Bool) -> Outcome { everAnswered ? .timedOut : .statusUnknown }
}
