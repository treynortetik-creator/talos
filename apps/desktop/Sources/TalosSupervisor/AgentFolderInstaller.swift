import Foundation
import TalosDesktopCore

/// The installer runs behind Create and "Update it": the clone's own `install.sh`, bounded, in its own process group (a time limit kills
/// the whole group), with a scrubbed environment. Blocking; the app runs it off the main thread. Raw output is for `log` only: what the
/// owner reads is the `SetupFailure` the result carries.
public enum AgentFolderInstaller {
  /// The installer runs the whole install, an update included: both get the same long limit. The repair's own check is short.
  public static let createTimeout: Double = 1800
  public static let updateTimeout: Double = 1800
  public static let checkTimeout: Double = 60

  public struct CreateRun: Sendable {
    public var outcome: AgentFolderSetup.Outcome
    public var schedulerLater: Bool
    /// Set when the outcome is not `.done`.
    public var failure: SetupFailure?
  }

  /// `install.sh --agent-dir <dir> --no-app --yes`. The scheduler marker is looked for in the environment this very child gets.
  /// `mark`: a file that names the folder while it is being made, written only when nothing was in it before. An install that was cut short
  /// leaves files the installer takes for somebody's own: with the mark, the next run puts them aside (renamed, never deleted) and starts anew.
  public static func create(
    repo: String, dir: String, env: [String: String], home: String, restored: Bool = false, mark: String? = nil, timeout: Double = AgentFolderInstaller.createTimeout, log: @Sendable (String) -> Void = { _ in }
  ) -> CreateRun {
    let existed = AgentFolderSetup.agentExisted(dir: dir, repo: repo)
    let cut = mark.map { AgentFolderSetup.cutShort(dir: dir, mark: $0) } ?? false
    if cut {
      let aside = dir + "-old-" + String(Int(Date().timeIntervalSince1970))
      let moved = rename(dir, aside) == 0
      log("\(dir) is what a stopped setup left: \(moved ? "moved to \(aside)" : "it could not be moved (error \(errno))")")
    }
    let argv = ["/bin/bash"] + AgentFolderSetup.installArguments(repo: repo, dir: dir, restored: restored)
    // a folder that is being made ends with Talos: the next run puts it aside and starts anew. One with something of the person's in it is
    // never cut short half way.
    let fresh = mark.map { !existed && (try? String(contentsOfFile: $0, encoding: .utf8)) == dir } ?? false
    let r = fresh
      ? SetupChildren.shared.run(argv, env: ClaudeEnvScrub.scrub(env), cwd: repo, timeout: timeout)
      : ProcessRunner.run(argv, env: ClaudeEnvScrub.scrub(env), cwd: repo, timeout: timeout, killGroup: true)
    if r.timedOut {
      log("installer timed out after \(Int(timeout))s for \(dir): \(r.err.suffix(400))")
      return CreateRun(
        outcome: .failed("The installer took too long and was stopped."), schedulerLater: false,
        failure: SetupFailure.fromInstaller(status: nil, stderr: r.err, timedOut: true, dir: dir, updating: false))
    }
    let marker = AgentFolderSetup.chronosMarkerPresent(at: AgentFolderSetup.chronosMarkerPath(env: env, fallbackHome: home))
    let res = AgentFolderSetup.installResult(
      status: r.status, stderr: r.err, agentExisted: existed, markerPresent: marker, connected: AgentFolderSetup.connectedToTalos(dir))
    if res.outcome == .done, let mark { unlink(mark) }
    if res.outcome == .done { return CreateRun(outcome: .done, schedulerLater: res.schedulerLater, failure: nil) }
    log("installer exit \(String(r.status)) for \(dir): \(r.err.suffix(600))")
    return CreateRun(
      outcome: res.outcome, schedulerLater: false,
      failure: SetupFailure.fromInstaller(status: r.status, stderr: r.err, timedOut: false, dir: dir, updating: false))
  }

  public struct UpdateRun: Sendable {
    public var ok: Bool
    public var failure: SetupFailure?
  }

  /// "Update it": `install.sh … --apply --yes` (exit 0 only; it runs the whole install, so it has Create's time), then, when it says
  /// "Next: ./install.sh …" (a kit 1.x carry), the plain install once more; then the repair's own check that the agent's entry really
  /// launches (`verify`, given the scrubbed environment, with its own short limit). Success is recorded only on `verified: true`. Anything
  /// else is a `SetupFailure`.
  public static func update(
    repo: String, dir: String, env: [String: String], timeout: Double = AgentFolderInstaller.updateTimeout, log: @Sendable (String) -> Void = { _ in },
    verify: @Sendable ([String: String]) -> RepairReport?
  ) -> UpdateRun {
    let e = ClaudeEnvScrub.scrub(env)
    func run(_ args: [String], _ what: String) -> (r: RunResult, failure: SetupFailure?) {
      let r = ProcessRunner.run(["/bin/bash"] + args, env: e, cwd: repo, timeout: timeout, killGroup: true)
      if r.timedOut || r.status != 0 {
        log("\(what) exit \(r.timedOut ? "timeout after \(Int(timeout))s" : String(r.status)) for \(dir): \(r.err.suffix(600))")
        return (r, SetupFailure.fromInstaller(status: r.timedOut ? nil : r.status, stderr: r.err, timedOut: r.timedOut, dir: dir, updating: true))
      }
      return (r, nil)
    }
    let first = run(AgentFolderSetup.updateArguments(repo: repo, dir: dir), "update")
    if let f = first.failure { return UpdateRun(ok: false, failure: f) }
    if AgentFolderSetup.updateNeedsPlainInstall(stdout: first.r.out) {
      let second = run(AgentFolderSetup.installArguments(repo: repo, dir: dir), "install after the update")
      if let f = second.failure { return UpdateRun(ok: false, failure: f) }
    }
    let report = verify(e)
    guard let report, report.ok, report.verified else {
      log("update exit 0 but the check did not pass for \(dir): \(report.map { "ok=\($0.ok) verified=\($0.verified) \($0.why)" } ?? "no answer")")
      return UpdateRun(ok: false, failure: .updateFailed(dir: dir, why: report?.why, log: first.r.err))
    }
    return UpdateRun(ok: true, failure: nil)
  }

  /// What the Update card lists, from the repair's own plan: `repair-agent-folder <dir> --json` without `--yes` (it changes nothing):
  /// `stale_hooks` (with which ones it would remove), `drops_pairing` and `pairing_note`. Never read from the installer's stderr. An answer
  /// that cannot be had says so (`FolderUpdate.unreadable`): an empty card would hide a pairing the update drops.
  public static func updatePlan(bun: String, repo: String, dir: String, env: [String: String], timeout: Double = AgentFolderInstaller.checkTimeout) -> FolderUpdate {
    let r = ProcessRunner.run([bun] + AgentFolderSetup.repairPlanArguments(repo: repo, dir: dir), env: ClaudeEnvScrub.scrub(env), cwd: repo, timeout: timeout, killGroup: true)
    guard !r.timedOut else { return FolderUpdate(dir: dir, unreadable: true) }
    var plan = FolderUpdate.parse(output: r.out, dir: dir)
    plan.unreadable = !plan.sawPlan
    return plan
  }

  /// Removes the stale hooks Talos wrote (`repair-agent-folder --yes`), before Connect: scrubbed environment (it refuses inside an agent
  /// session), its own process group, bounded. true only when it said `ok`; the card then connects. Anything else is a stop with its plain `why`.
  public static func removeStaleHooks(
    bun: String, repo: String, dir: String, env: [String: String], timeout: Double = AgentFolderInstaller.checkTimeout
  ) -> RepairReport? {
    let r = ProcessRunner.run(
      [bun] + AgentFolderSetup.repairArguments(repo: repo, dir: dir), env: ClaudeEnvScrub.scrub(env), cwd: repo, timeout: timeout, killGroup: true)
    if r.timedOut { return nil }
    return RepairReport.parse(r.out)
  }

  /// The check itself: `<bun> --no-env-file run <clone>/apps/bridge/src/cli.ts repair-agent-folder <dir> --json` (no `--yes`: it only
  /// looks). nil when the program could not run or printed no report.
  public static func verifyWithCLI(bun: String, repo: String, dir: String, env: [String: String], timeout: Double = AgentFolderInstaller.checkTimeout) -> RepairReport? {
    let r = ProcessRunner.run(
      [bun, "--no-env-file", "run", repo + "/apps/bridge/src/cli.ts", "repair-agent-folder", dir, "--json"], env: env, cwd: repo, timeout: timeout,
      killGroup: true)
    if r.timedOut { return nil }
    return RepairReport.parse(r.out)
  }
}
