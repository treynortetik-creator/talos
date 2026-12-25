import Foundation
import TalosDesktopCore

/// The guard of the swap (#1672). The swap waits for the new app's healthy report and puts the old one back without it, but that process is gone
/// when the Mac loses power in between, and a new app that cannot start would then stay. So right before the swap this app leaves the swap's exact
/// command with `--resume` in `swap-guard.sh`. The scheduler's timer (apps/chronos/bin/chronos-tick.sh: at login and every five minutes) runs that
/// file once it is five minutes old; it does nothing while the swap runs. It is the apply script this app copied, never the new release's own code.
/// Not a login job of its own: macOS would announce it as "bash". A Mac without the scheduler, or with its timer off, has no
/// guard, and neither has a Talos home in another place than `~/.config/talos/app`: the timer looks only there. When it gives up, it runs the
/// signed app that is there for one fixed chat line (`UpdateGaveUp`).
extension AutoUpdater {
  /// After a power cut the network can come back later than the Mac, and healthy means connected.
  static let guardHealthWait = 900
  var guardPath: String { dir + "/swap-guard.sh" }

  static func guardScript(argv: [String], env: [String: String]) -> String {
    let set = env.keys.sorted().map { LaunchSpec.shellQuote("\($0)=\(env[$0] ?? "")") }
    let run = (argv + ["--health-wait", String(guardHealthWait), "--resume"]).map(LaunchSpec.shellQuote)
    return "#!/bin/bash\nexec /usr/bin/env -i " + (set + run).joined(separator: " ") + "\n"
  }

  /// The swap's command, the same for the swap itself and the guard.
  func swapArgv(_ r: Ready, ref: String) -> [String] {
    let m = r.manifest
    return [
      "/bin/bash", scriptPath, "--swap", "--checkout", r.checkout, "--commit", m.gitSha, "--to", ref, "--zip", r.zip, "--sha256",
      m.zipSha256, "--team", m.teamId, "--dest", r.dest, "--result", resultPath,
      "--health-file", healthPath(m.version), "--health-wait", String(Int(options.healthWait)), "--version", m.version,
      "--repo-url", options.repoURL, "--release-version", m.version, "--git", resolvedGit ?? "",  // no resolved git: the preflight below refuses first (an empty --git would be exit 64)
    ]
  }

  /// Right before the swap starts. An update goes on without it, as before.
  func armGuard(_ argv: [String], env: [String: String]) {
    for f in ["kit-before-swap", "swap-guard.tries"] { try? FileManager.default.removeItem(atPath: dir + "/" + f) }  // an earlier update's
    do { try AtomicFile.write(Data(Self.guardScript(argv: argv, env: env).utf8), to: guardPath, mode: 0o600) } catch {
      audit("guard_not_armed", ["error": "\(error)"])
    }
  }

  func disarmGuard() {
    for f in [guardPath, dir + "/swap-guard.tries", dir + "/kit-before-swap"] { try? FileManager.default.removeItem(atPath: f) }
  }

  /// The guard is at work right now (it writes its pid first thing): it decides, and this app waits. A process that did not start when the
  /// file was written is another one with an old number.
  var guardAlive: Bool {
    let path = dir + "/swap-guard.pid"
    guard let d = FileManager.default.contents(atPath: path), d.count < 32,
      let pid = Int32(String(decoding: d, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)), pid > 1,
      let written = (try? FileManager.default.attributesOfItem(atPath: path))?[.modificationDate] as? Date, let started = hooks.processStart(pid)
    else { return false }
    return abs(started - written.timeIntervalSince1970) < 30
  }
}
