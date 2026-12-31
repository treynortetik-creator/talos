// The Claude row of the readiness screen. Ported from t3code apps/web/src/onboarding/providerReadiness.logic.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md).
// States follow getOnboardingProviderState (checking, install, signIn, ready, attention), with two of Talos's own added: installing (an
// install is running here) and update (Claude is older than Talos needs).
import Foundation

/// What `talos-app ready --json` says that the screen needs. A null fact stays nil: the probe could not establish it.
public struct ReadyFacts: Equatable, Sendable {
  public struct Claude: Equatable, Sendable {
    public var found: Bool
    public var version: String?
    public var tooOld: Bool?
    /// The phase of the last `talos-app claude install` (`checking`, `installing`, `verifying`, `done`, `failed`); nil when there is none.
    public var installPhase: String?
    public init(found: Bool, version: String? = nil, tooOld: Bool? = nil, installPhase: String? = nil) {
      self.found = found
      self.version = version
      self.tooOld = tooOld
      self.installPhase = installPhase
    }
  }

  public struct Account: Equatable, Sendable {
    /// nil means unknown, and unknown is not signed out.
    public var signedIn: Bool?
    public var planLabel: String?
    /// One plain sentence on why Talos will not start on this account; nil for an own login on a paid plan (Pro, Max, Team or Enterprise).
    public var problem: String?
    /// The bridge's own short code for `problem`.
    public var problemCode: String?
    /// Signed in, but on a free or API plan: another account may have the paid one.
    public var needsPaidPlan: Bool { problemCode == "not a paid plan" }
    /// Claude's server answered with this sign-in just now. False or nil: not known, since a saved sign-in may have run out.
    public var checked: Bool?
    public init(signedIn: Bool? = nil, planLabel: String? = nil, problem: String? = nil, problemCode: String? = nil, checked: Bool? = nil) {
      self.checked = checked
      self.signedIn = signedIn
      self.planLabel = planLabel
      self.problem = problem
      self.problemCode = problemCode
    }
  }

  public var claude: Claude
  public var account: Account?
  public init(claude: Claude, account: Account? = nil) {
    self.claude = claude
    self.account = account
  }

  /// The command's one JSON object. nil when it is not one, or has no `claude` object (no data is not "ready").
  public static func parse(_ data: Data) -> ReadyFacts? {
    guard let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let c = o["claude"] as? [String: Any],
      let found = c["found"] as? Bool
    else { return nil }
    let install = (c["install"] as? [String: Any])?["phase"] as? String
    let a = o["account"] as? [String: Any]
    return ReadyFacts(
      claude: .init(found: found, version: c["version"] as? String, tooOld: c["tooOld"] as? Bool, installPhase: install),
      account: a.map { .init(signedIn: $0["signedIn"] as? Bool, planLabel: $0["planLabel"] as? String, problem: $0["problem"] as? String, problemCode: $0["problemCode"] as? String, checked: $0["checked"] as? Bool) })
  }
}

public enum ClaudeRowState: Equatable, Sendable {
  case checking, installing, install, update, signIn, attention, ready

  /// Start is offered only when Claude is ready.
  public var allowsStart: Bool { self == .ready }
}

public enum ClaudeReadiness {
  /// One state for the Claude row. The order is the precedence: a running install says so first, then no data, not found, too old, signed out,
  /// a refused account, ready. No report about the account (offline) is a refusal only with `needsReport`: before an old Mac
  /// is cut off. A sign-in that is not known (nil) is not a sign-in problem.
  public static func state(_ facts: ReadyFacts?, needsReport: Bool = false) -> ClaudeRowState {
    guard let facts else { return .checking }
    if let p = facts.claude.installPhase, p == "checking" || p == "installing" || p == "verifying" { return .installing }
    if !facts.claude.found { return .install }
    if facts.claude.tooOld == true { return .update }
    if facts.account?.signedIn == false { return .signIn }
    if let a = facts.account, a.problem?.isEmpty == false, needsReport || a.problemCode != "no account report" { return .attention }
    return .ready
  }
}

/// Sign-in on the SDK runtime: after the code is sent, `talos-app ready --json` is asked until it says signed in, or the time is up.
public enum SignInPoll {
  public static let interval: Double = 2
  public static let limit: Double = 120

  public enum Verdict: Equatable, Sendable { case signedIn, keepWaiting, timedOut }

  public static func verdict(signedIn: Bool?, waited: Double, limit: Double = SignInPoll.limit) -> Verdict {
    if signedIn == true { return .signedIn }
    return waited >= limit ? .timedOut : .keepWaiting
  }
}
