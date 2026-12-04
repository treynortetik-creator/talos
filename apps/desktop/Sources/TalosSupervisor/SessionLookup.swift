import Foundation
import TalosDesktopCore

/// "Find a running session" (Adopt), without the window: from the blockers a takeover check found, the plan to copy from the one that holds
/// Telegram or the bridge, or the plain reason there is none. The program saved is the Claude of the holder's group, never its first process
/// (the old kit's start script ends in `exec bun … start`, so bun leads and the Claude is its child).
public enum SessionLookup {
  public struct Found: Equatable, Sendable {
    public var plan: AdoptPlan?
    public var note: String
  }

  public static func look(
    blockers: [TakeoverCheck.Blocker], claudePath: String, probe: SystemProbe,
    snapshot: (Int32) -> ProcessSnapshot? = { ProcessInspect.snapshot($0) },
    groupPids: (Int32) -> [Int32]? = { ProcessInspect.groupPids($0) }
  ) -> Found {
    // a blocker that only says the folder could not be checked has no session behind it
    guard let b = blockers.first(where: { $0.resource != .folderUnknown }) else {
      return Found(plan: nil, note: "No other session holds Telegram or the bridge.")
    }
    let session = AdoptSession.claude(group: b.sessionPid, snapshot: snapshot, groupPids: groupPids)
    guard case .claude(let snap) = session else {
      return Found(plan: nil, note: AdoptSession.note(session, holder: b) ?? "Couldn\u{2019}t read that session\u{2019}s command.")
    }
    let claude = claudePath == "auto" ? "claude" : claudePath
    let env = LoginShellEnv.build(shellEnv: probe.loginShellEnv() ?? [:], overrides: [:])
    let resolved = LoginShellEnv.which(claude, path: env["PATH"], isExecutable: FileManager.default.isExecutableFile)
    let entry = resolved.flatMap { probe.agents(claude: $0, env: env) }.flatMap { AgentsList.interactive($0, pid: snap.pid) }
    guard let plan = AdoptPlan.from(snapshot: snap, agentsEntry: entry, loginEnv: env) else {
      return Found(plan: nil, note: "Couldn't read that session's command.")
    }
    return Found(
      plan: plan,
      note: plan.envReadable
        ? "Type /exit in that terminal, then press Continue."
        : "macOS doesn't show another process's environment. If your Terminal command sets variables (VAR=value claude …), paste the whole command into Import below first. Then type /exit in that terminal and press Continue."
    )
  }
}
