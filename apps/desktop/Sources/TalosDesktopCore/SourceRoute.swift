import Foundation

/// How the first setup gets Talos's code, and whether it needs Apple's developer tools to do it. On a Mac without them /usr/bin/git is a
/// stub that opens "install the command line developer tools", so a release that carries its source tarball hash (`TalosSourceSHA256`)
/// must never need git: it downloads the verified tarball and marks it with the commit stamped in the signed app (`.talos-commit`).
/// The git that is safe to run is `CloneProvisioner.findGit(cltInstalled:isExecutable:)` (never Apple's stub); this only decides the route.
public enum SourceRoute: Equatable, Sendable {
  /// Only a retry over an existing git checkout needs its history for the git updater.
  case archive(git: String?)
  /// A build with a commit stamp but no tarball hash: `git clone` of the public tag. Needs git, so the developer tools first.
  case clone

  public static func decide(expectedSourceSHA256: String?, safeGit: @autoclosure () -> String?, existingCheckout: Bool = false) -> SourceRoute {
    expectedSourceSHA256 == nil ? .clone : .archive(git: existingCheckout ? safeGit() : nil)
  }

  public var needsDeveloperTools: Bool { self == .clone }
}
