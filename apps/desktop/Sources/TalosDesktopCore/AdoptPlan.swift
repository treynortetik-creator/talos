import Foundation

/// Adopt a running session (DESKTOP-SPEC 4.7): pre-fill `agent_dir`, `args`, the relevant `env` and `session.id` from the
/// live process that holds Telegram or the bridge. Pure: the caller reads the snapshot (KERN_PROCARGS2, proc_pidinfo).
public struct AdoptPlan: Equatable, Sendable {
  public var pid: Int32
  public var agentDir: String
  public var claudePath: String
  public var args: [String]
  public var env: [String: String]
  public var sessionId: String?
  /// macOS 26 returns no environment for another process in KERN_PROCARGS2, even the same user's (OBSERVED
  /// 2026-10-30, also `ps -E`). Then `env` is empty and the owner checks the variables his Terminal command sets.
  public var envReadable: Bool

  /// Variables that describe the terminal or the shell, not the agent. Never copied into desktop.json.
  static let terminalVars: Set<String> = [
    "TERM", "COLORTERM", "TERM_PROGRAM", "TERM_PROGRAM_VERSION", "TERM_SESSION_ID", "SHLVL", "PWD", "OLDPWD", "_",
    "TMUX", "TMUX_PANE", "ITERM_SESSION_ID", "ITERM_PROFILE", "LC_TERMINAL", "LC_TERMINAL_VERSION",
    "__CFBundleIdentifier", "__CF_USER_TEXT_ENCODING", "XPC_SERVICE_NAME", "XPC_FLAGS", "SECURITYSESSIONID",
    "COMMAND_MODE", "LOGNAME", "USER", "HOME", "SHELL",
    "TMPDIR", "SSH_AUTH_SOCK", "LaunchInstanceID", "OSLogRateLimit",
  ]

  /// `snapshot.argv[0]` is the claude binary as launched; the rest are its args. The env kept is what differs from the
  /// login shell's env (so `TALOS_APP_BRIDGE=1 claude …` comes over, PATH and friends don't).
  public static func from(
    snapshot: ProcessSnapshot, agentsEntry: AgentEntry?, loginEnv: [String: String], home: String = NSHomeDirectory()
  ) -> AdoptPlan? {
    guard let first = snapshot.argv.first, let dir = snapshot.cwd ?? agentsEntry?.cwd else { return nil }
    let raw = Array(snapshot.argv.dropFirst())
    var env: [String: String] = [:]
    for (k, v) in snapshot.env where !terminalVars.contains(k) && !ClaudeEnvScrub.isInherited(k) && loginEnv[k] != v {
      env[k] = v
    }
    let id = agentsEntry?.sessionId ?? ResumeRewrite.sessionId(in: raw).map { $0.lowercased() }
    return AdoptPlan(
      pid: snapshot.pid, agentDir: dir, claudePath: stableClaude(first, home: home),
      args: ResumeRewrite.strip(raw), env: env, sessionId: id.flatMap { ResumeRewrite.isUUID($0) ? $0 : nil },
      envReadable: !snapshot.env.isEmpty)
  }

  /// The program to save for a running claude's argv[0]. A native install runs `<home>/.local/share/claude/versions/<n>`, Claude Code's own
  /// versions folder, whose file is replaced at every update: saving it would pin one old version as a "chosen" program that setup never
  /// updates. That, and a bare name, are "auto" (Talos looks after `~/.local/bin/claude`). Any other path, a `claude/versions` folder the
  /// owner made included, is the owner's own choice and is kept. Both sides are resolved first (`..` gone, links followed), so a path
  /// that only looks like the folder, or a home reached through a link, is judged by where it really is. `$XDG_DATA_HOME` is not read:
  /// nothing in this repo says Claude Code's installer honours it.
  static func stableClaude(_ argv0: String, home: String = NSHomeDirectory()) -> String {
    guard argv0.contains("/") else { return "auto" }
    let versions = resolved(home) + "/.local/share/claude/versions/"
    let path = resolved(argv0)
    return path.hasPrefix(versions) && path.count > versions.count ? "auto" : argv0
  }

  /// `..` gone first, then the real path when the file is there (a link to a folder is followed too); a path that does not exist is the
  /// cleaned text.
  private static func resolved(_ p: String) -> String {
    let clean = (p as NSString).standardizingPath
    guard let r = realpath(clean, nil) else { return clean }
    defer { free(r) }
    return String(cString: r)
  }

  /// The config the cold start under tmux will use. The session's confirmation is cleared: the owner confirms the dialog
  /// once in the pane.
  public func applied(to c: DesktopConfig, home: String) -> DesktopConfig {
    var n = c
    n.agentDir = agentDir.hasPrefix(home + "/") ? "~" + agentDir.dropFirst(home.count) : agentDir
    n.claudePath = claudePath
    n.args = MainChannelFlag.ensured(args)
    // Unreadable: keep what desktop.json already has. Either way the bridge variables stay, or a cold start would run an
    // agent the bridge reports as not live (audit D45).
    n.env = BridgeEnv.merged(envReadable ? env : c.env)
    if let id = sessionId, id != c.session.id {
      n.session = DesktopConfig.Session(id: id, previousIds: c.session.previousIds)
    }
    return n
  }
}

/// Which process of a holder's group Adopt copies the program and arguments from. The group leader is not always the claude: the old
/// kit's `start-talos.sh` ends in `exec bun … cli.ts start`, so the leader is bun, and claude is its child. Copying the leader would save
/// bun as the program and start the agent with bun's arguments.
public enum AdoptSession {
  public enum Found: Equatable, Sendable {
    case claude(ProcessSnapshot)
    /// The group runs something else (`program` is its name) and no claude.
    case notClaude(program: String)
    /// Nothing of the group could be read.
    case unreadable
  }

  public static func claude(
    group pgid: Int32, snapshot: (Int32) -> ProcessSnapshot?, groupPids: (Int32) -> [Int32]?
  ) -> Found {
    let leader = snapshot(pgid)
    if let leader, FolderAgents.isClaude(leader.argv) { return .claude(leader) }
    let members = (groupPids(pgid) ?? []).sorted().compactMap { $0 == pgid ? nil : snapshot($0) }
    if let c = members.first(where: { FolderAgents.isClaude($0.argv) }) { return .claude(c) }
    guard let any = leader ?? members.first else { return .unreadable }
    return .notClaude(program: any.argv.first.map { ($0 as NSString).lastPathComponent } ?? "a program")
  }

  public static func note(_ found: Found, holder: TakeoverCheck.Blocker) -> String? {
    switch found {
    case .claude: return nil
    case .notClaude(let program):
      return "That agent is running \(program), not Claude, so Talos can\u{2019}t take it over. Quit it, then press Start Talos."
    case .unreadable:
      return holder.isLeftoverTelegram
        ? "\(BlockedText.telegramHolderLine(pid: holder.holderPid, command: holder.holderCommand)) There is no Claude to take over: press \u{201C}\(BlockedText.stopItButton)\u{201D} to end it."
        : "Talos can\u{2019}t read that agent any more (it may have just quit). Press Start Talos."
    }
  }
}

/// The Connect card's words: plain sentences built from what the adopt plan says it will do. The plan's own text (file names, the bridge's
/// words) stays behind Details.
public enum AdoptPlanText {
  public static func sentences(_ plan: String) -> [String] {
    var out: [String] = []
    if plan.contains("would write the talos-app server") || plan.contains("will write the talos-app server") {
      out.append("Talos will connect this folder to your agent. Any other connections you have in it are kept.")
    } else if plan.contains("is already up to date") {
      out.append("This folder is already connected to your agent.")
    }
    if plan.contains("the MCP-apps hooks") && !plan.contains("so no hooks are written") {
      out.append("Talos will also add the settings that let your apps work with the agent.")
    }
    if plan.contains("the talos-app server in ") && plan.contains(" is stale:") {
      out.append("The connection already in this folder is out of date, and connecting replaces it.")
    }
    if plan.contains("CLAUDE.md, memory/, wiki/ and your skills are not touched") {
      out.append("Your notes, memory and skills are not touched.")
    }
    let update = FolderUpdate.parse(output: plan, dir: "")
    out += update.lines
    if plan.contains("kit 1.x install") { out.append("This folder is from an older Talos. You can update it after connecting.") }
    return out
  }
}
