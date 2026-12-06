import Foundation

/// Lane 3: which apps an agent may see and drive on this Mac, bound to the app's code signature, not to its name.
///
/// A bundle id is only a claim: any app, signed or not, can put any id in its Info.plist. So an entry on the owner's list holds the
/// app's designated requirement (the rule macOS itself uses to tell one signed app from another) and its team id, and an app counts
/// as allowed only while the running code (or, for opening it, the app on disk) satisfies that requirement and has that team id.
///
/// Signing kinds, decided here:
/// - Apple's own apps and apps signed by a developer: the requirement names the signer, so updates of the same app keep the grant.
/// - Ad-hoc signed (no developer, common for apps built at home): the requirement is the exact build's hash, so the grant covers that
///   one build. A rebuilt or updated app asks again. Never widened to the bundle id.
/// - Unsigned, or no app id at all: never allowed and never asked about; the agent is told why.

/// Who a refusal is about, so the Mac can measure that app's signature for the owner's card.
public enum ScreenSubject: Sendable, Equatable {
  /// A running process (the app in front, the window under the pointer, the window asked for).
  case running(pid: Int32)
  /// An app on disk (opening one that is not running yet).
  case installed(path: String)
}

/// What macOS says an app's signature is.
public struct ScreenCodeIdentity: Sendable, Equatable {
  public enum Signer: String, Sendable, Equatable {
    /// Signed by Apple (the system's own apps).
    case apple
    /// Signed with a developer's certificate (team id set).
    case developer
    /// Signed with no certificate: the requirement is this one build.
    case adhoc
  }

  public var bundleID: String
  public var teamID: String?
  /// The designated requirement, as macOS prints it.
  public var requirement: String
  public var name: String
  public var signer: Signer

  public init(bundleID: String, teamID: String?, requirement: String, name: String, signer: Signer) {
    self.bundleID = bundleID
    self.teamID = teamID
    self.requirement = requirement
    self.name = name
    self.signer = signer
  }
}

public enum ScreenCodeLookup: Sendable, Equatable {
  case signed(ScreenCodeIdentity)
  /// No valid signature: it can never be put on the list.
  case unsigned(name: String)
  /// No bundle id: nothing to put on the list.
  case noBundleID(name: String)
  /// The process ended or the app is not there.
  case gone
}

/// The Security framework, or a fake.
public protocol ScreenCodeSigning: Sendable {
  func lookup(pid: Int32) -> ScreenCodeLookup
  func lookup(appPath: String) -> ScreenCodeLookup
  /// The running code satisfies `app`'s requirement and has its team id. False whenever it cannot be told.
  func matches(pid: Int32, app: ScreenAllowedApp) -> Bool
  /// The app on disk satisfies `app`'s requirement and has its team id. False whenever it cannot be told.
  func matches(appPath: String, app: ScreenAllowedApp) -> Bool
  /// The running process is Apple's own code and is the program it claims to be (`identifier "<id>" and anchor apple`). False
  /// whenever it cannot be told.
  func isApple(pid: Int32, identifier: String) -> Bool
}

/// One app the owner let agents use on this Mac, as the screen gates read it. Only `ScreenAllowStore` makes these from the owner's
/// signed approvals; the gates never trust the bundle id alone.
public struct ScreenAllowedApp: Sendable, Equatable, Codable {
  public var bundleID: String
  public var teamID: String?
  public var designatedRequirement: String?
  public var name: String
  /// When the owner allowed it (ISO 8601), "" when not known.
  public var addedAt: String
  public init(bundleID: String, teamID: String? = nil, designatedRequirement: String? = nil, name: String = "", addedAt: String = "") {
    self.bundleID = bundleID
    self.teamID = teamID
    self.designatedRequirement = designatedRequirement
    self.name = name.isEmpty ? bundleID : name
    self.addedAt = addedAt
  }
}

/// The list for one request: the entries and the signature check. An app is allowed when its bundle id is on the list exactly and its
/// code passes that entry's signature check. Each pid is checked once per request.
public struct ScreenAllowed: Sendable {
  public let apps: [ScreenAllowedApp]
  let signing: any ScreenCodeSigning
  /// Setting "Let my agent use any app" is on: no per-app list applies (the lock screen and the system's security prompts, in
  /// `ScreenDenied`, still do).
  public let anyApp: Bool
  private let memo = PidMemo()

  public init(apps: [ScreenAllowedApp], signing: any ScreenCodeSigning, anyApp: Bool = false) {
    self.anyApp = anyApp
    self.apps = apps.compactMap { a in
      var a = a
      a.bundleID = a.bundleID.trimmingCharacters(in: .whitespaces)
      return a.bundleID.isEmpty ? nil : a
    }
    self.signing = signing
  }

  public var bundleIDs: Set<String> { Set(apps.map(\.bundleID)) }

  func entry(_ bundleID: String?) -> ScreenAllowedApp? {
    guard let b = bundleID, !b.isEmpty, !ScreenDenied.contains(b) else { return nil }
    return apps.first { $0.bundleID == b }
  }

  /// With "Let my agent use any app" on, every app with an id counts except the lock screen and the system's security prompts (the
  /// same `ScreenDenied` rule that keeps them off the list). A missing or empty id is refused as before.
  /// The apps in `ScreenListOnly` (system apps and every browser) stay LIST-ONLY while it is on: they work only if the owner added
  /// them through the allowed list. Every verb goes through the app's bundle id, so this holds for keys and typing too.
  private func anyAppPermits(_ bundleID: String?) -> Bool {
    guard anyApp, let b = bundleID?.trimmingCharacters(in: .whitespacesAndNewlines), !b.isEmpty else { return false }
    return !ScreenDenied.contains(b) && !ScreenListOnly.contains(b)
  }

  /// The app is on the list or the setting makes the list moot (no signature check: used only to pick the words of a refusal).
  func covers(bundleID: String) -> Bool { anyAppPermits(bundleID) || entry(bundleID) != nil }

  public func allows(bundleID: String?, pid: Int32) -> Bool {
    if anyAppPermits(bundleID) { return true }
    guard let e = entry(bundleID) else { return false }
    return memo.get(pid: pid, bundleID: e.bundleID) { signing.matches(pid: pid, app: e) }
  }

  /// Apple's own code, asked once per pid per request (the desktop windows).
  public func isAppleProcess(_ pid: Int32, claiming id: String) -> Bool {
    memo.get(pid: pid, bundleID: "apple:" + id) { signing.isApple(pid: pid, identifier: id) }
  }

  public func allowsInstalled(bundleID: String, appPath: String) -> Bool {
    if anyAppPermits(bundleID) { return true }
    guard let e = entry(bundleID) else { return false }
    return signing.matches(appPath: appPath, app: e)
  }

  final class PidMemo: @unchecked Sendable {
    private let lock = NSLock()
    private var seen: [String: Bool] = [:]
    func get(pid: Int32, bundleID: String, _ check: () -> Bool) -> Bool {
      let k = "\(pid)|\(bundleID)"
      if let v = lock.withLock({ seen[k] }) { return v }
      let v = check()
      lock.withLock { seen[k] = v }
      return v
    }
  }
}

/// Apps that stay list-only while "Let my agent use any app" is on: iPhone Mirroring, System Settings, Keychain Access, Passwords and
/// every web browser (agents use the agent browser for the web, and a browser can show the Talos web app and its cards). They work
/// only if the owner added them through the allowed list. Browsers match by prefix, so beta, canary and developer builds count.
public enum ScreenListOnly {
  public static let bundleIDs: [String] = [
    "com.apple.ScreenContinuity", "com.apple.systempreferences", "com.apple.keychainaccess", "com.apple.Passwords",
  ]
  /// Browser ids; a trailing "." or letters after the name (".beta", "firefoxdeveloperedition") are variants of the same browser.
  public static let browserPrefixes: [String] = [
    "com.apple.safari", "com.google.chrome", "org.mozilla.firefox", "company.thebrowser.browser", "com.microsoft.edgemac",
    "com.brave.browser", "org.chromium.chromium", "com.operasoftware.opera", "com.vivaldi.vivaldi", "com.kagi.kagimacos",
  ]
  public static func contains(_ bundleID: String) -> Bool {
    let b = bundleID.lowercased()
    return bundleIDs.contains { $0.lowercased() == b } || browserPrefixes.contains { b.hasPrefix($0) }
  }
}
