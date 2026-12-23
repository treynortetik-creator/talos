// Ported from t3code apps/web/src/components/desktopUpdate.logic.ts, commit 6e864a17b24898fb91aee5dcb0ef145659c26111, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// From getDesktopUpdateReleaseUrl: one release's page is <releases page>/tag/<tag>. T3 builds the tag from the version; Talos takes it from the
// signed manifest.
import Foundation

/// Where one release's notes are published. Made only from a manifest whose signature passed (`AutoUpdater`), so the tag is a checked one
/// (`ReleaseManifest.fields`: letters, digits, dot, dash, underscore). The address is always the official releases page: the feed setting
/// in desktop.json never takes part.
public struct ReleaseNotes: Equatable, Sendable {
  public let version: String
  public let tag: String
  public init(version: String, tag: String) {
    self.version = version
    self.tag = tag
  }

  public var url: URL? { URL(string: AutoUpdate.releasesPage + "/tag/" + tag) }

  /// The notes to offer beside `s`: only those of the very version the window names, so a release that replaced it (or was replaced) never
  /// lends its notes.
  public static func offered(_ known: ReleaseNotes?, for s: UpdateStatus) -> ReleaseNotes? {
    guard let known, known.url != nil, known.version == s.notesVersion else { return nil }
    return known
  }
}

extension UpdateStatus {
  /// The version of an update that is known and not yet being installed.
  var notesVersion: String? {
    switch self {
    case .needsAllow(let v, _), .downloading(let v, _), .verifying(let v), .fetching(let v), .available(let v), .availableAfterSetup(let v): return v
    default: return pendingVersion
    }
  }
}

/// The words of the update window's button for the notes, and of what it says when they cannot be shown.
public enum ReleaseNotesCopy {
  public static let button = "What\u{2019}s new"
  public static let tip = "Read what\u{2019}s new in this version (\u{2318}I)"
  public static let problemTitle = "Talos couldn\u{2019}t show what\u{2019}s new"
  public static func missing(_ version: String) -> String {
    "The page for Talos \(UpdateStatus.one(version)) isn\u{2019}t online. It may have been taken down or replaced by a newer version. Try again later."
  }
  public static let noBrowser = "Your web browser didn\u{2019}t open. Open it yourself, then try again."
}
