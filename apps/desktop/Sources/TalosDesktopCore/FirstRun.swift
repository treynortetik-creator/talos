import Foundation

/// The first-run checklist (DESKTOP-SPEC 6.6): one row per thing the app needs, each green or a one-line fix. Nothing
/// blocks (D10). The inputs are gathered by the app; this decides what each means.
public enum FirstRun {
  public struct Inputs: Equatable, Sendable {
    public var claudeVersion: String?  // nil = not found
    public var authSignedIn: Bool?  // nil = couldn't tell
    public var bunPath: String?
    public var tmuxVersionOutput: String?  // `tmux -V`, nil = not found
    public var bridgeEnvPresent: Bool
    public var agentDir: String
    public var agentDirTrusted: Bool?  // nil = unknown until the first start
    public var home: String
    /// Whether the `talos-app` command can be found (PATH, desktop.json or the agent folder's .mcp.json). nil = not checked: no row.
    public var talosAppFound: Bool?
    /// Whether `desktop.json` exists, which only Create, Adopt, Choose or Import makes. nil = not checked: no row.
    public var setupDone: Bool?
    /// Why the agent folder desktop.json names can't be used (`AgentFolderCheck`), once setup is done. nil = fine.
    public var agentFolderProblem: String?
    /// The programs as found, by absolute path (`claude`, `bun`, `tmux`), shown under their rows. Empty = not shown.
    public var paths: [String: String]
    /// `bun --version`, parsed. nil = not read.
    public var bunVersion: String?
    /// The app's own python (`BundledPython.live`): nil = this app carries none, no row.
    public var python: BundledPython.Status?
    /// Main runs on the SDK (desktop.json says so now): tmux is optional and the first start asks for no dev-channel answer.
    public var mainOnSdk: Bool
    /// On the SDK: the SDK host reports Main up.
    public var sdkMainUp: Bool

    public init(
      claudeVersion: String? = nil, authSignedIn: Bool? = nil, bunPath: String? = nil, tmuxVersionOutput: String? = nil,
      bridgeEnvPresent: Bool = false, agentDir: String = "~/talos-agent", agentDirTrusted: Bool? = nil, home: String,
      talosAppFound: Bool? = nil, setupDone: Bool? = nil, agentFolderProblem: String? = nil,
      paths: [String: String] = [:], bunVersion: String? = nil, python: BundledPython.Status? = nil, mainOnSdk: Bool = false, sdkMainUp: Bool = false
    ) {
      self.claudeVersion = claudeVersion
      self.authSignedIn = authSignedIn
      self.bunPath = bunPath
      self.tmuxVersionOutput = tmuxVersionOutput
      self.bridgeEnvPresent = bridgeEnvPresent
      self.agentDir = agentDir
      self.agentDirTrusted = agentDirTrusted
      self.home = home
      self.talosAppFound = talosAppFound
      self.setupDone = setupDone
      self.agentFolderProblem = agentFolderProblem
      self.paths = paths
      self.bunVersion = bunVersion
      self.mainOnSdk = mainOnSdk
      self.sdkMainUp = sdkMainUp
      self.python = python
    }
  }

  public enum State: Equatable, Sendable {
    case ok
    /// A one-line fix. Never a blocker.
    case fix(String)
    case unknown(String)
  }

  public struct Row: Equatable, Sendable, Identifiable {
    public var id: String
    public var title: String
    public var state: State
    /// A second line under the title (the program's absolute path). nil = none.
    public var detail: String?
    public var isOK: Bool { state == .ok }
  }

  public static func rows(_ i: Inputs) -> [Row] {
    var r = baseRows(i)
    for k in r.indices where r[k].isOK { r[k].detail = i.paths[r[k].id] }
    return r
  }

  private static func baseRows(_ i: Inputs) -> [Row] {
    var r: [Row] = []
    // The one step that makes the setup. Named, first, and the other rows never point back at a pane that can't help yet.
    if let done = i.setupDone {
      if !done {
        r.append(Row(id: "agentfolder", title: "Agent folder", state: .fix(setupStep)))
      } else if let problem = i.agentFolderProblem {
        r.append(Row(id: "agentfolder", title: "Agent folder", state: .fix(problem)))
      } else {
        r.append(Row(id: "agentfolder", title: "Agent folder: \(i.agentDir)", state: .ok))
      }
    }
    switch i.python {
    case .none: break
    case .some(.ready): r.append(Row(id: "python", title: "Talos's own python", state: .ok))
    case .some(.working): r.append(Row(id: "python", title: "Talos's own python", state: .unknown("Being set up. Check again in a moment.")))
    case .some(.failed(let why)):
      r.append(Row(id: "python", title: "Talos's own python", state: .fix("Talos could not set it up: \(why). Press Try again.")))
    }
    if let v = i.claudeVersion, !v.isEmpty {
      r.append(Row(id: "claude", title: "claude \(v)", state: .ok))
    } else if i.claudeVersion != nil {
      r.append(Row(id: "claude", title: "claude", state: .unknown("Found, but its version couldn't be read.")))
    } else {
      r.append(Row(id: "claude", title: "claude", state: .fix("Not found. Install Claude Code, then reopen Talos.")))
    }
    switch i.authSignedIn {
    case .some(true): r.append(Row(id: "auth", title: "Claude signed in", state: .ok))
    case .some(false):
      r.append(Row(id: "auth", title: "Claude signed in", state: .fix(OnboardingText.signInAuthRow)))
    case .none:
      r.append(Row(id: "auth", title: "Claude signed in", state: .unknown("Couldn't check. Press Sign in to Claude below, or Check again.")))
    }
    r.append(
      i.bunPath != nil
        ? Row(id: "bun", title: i.bunVersion.map { "bun \($0)" } ?? "bun", state: .ok)
        : Row(id: "bun", title: "bun", state: .fix("Not found. The Talos bridge runs on bun; install it from bun.sh.")))
    if let found = i.talosAppFound {
      r.append(
        found
          ? Row(id: "talosapp", title: "talos-app command", state: .ok)
          : Row(id: "talosapp", title: "talos-app command", state: .fix("Not found, so Sign in can't run. \(MacSettingsText.setupPath) \u{2192} talos-app command.")))
    }
    if let out = i.tmuxVersionOutput, TmuxCommands.versionIsSupported(out) {
      r.append(Row(id: "tmux", title: "tmux \(out.split(separator: " ").last.map(String.init) ?? "")", state: .ok))
    } else if i.mainOnSdk {
      // Main runs on the SDK: tmux keeps nothing alive, so a missing or old one is not a failure and has no fix button
      let said = i.tmuxVersionOutput.flatMap { $0.isEmpty ? nil : "\($0) is older than 3.2. " } ?? ""
      r.append(Row(id: "tmux", title: "tmux (optional)", state: .unknown("\(said)Optional. Your main agent runs without it.")))
    } else if let out = i.tmuxVersionOutput, !out.isEmpty {
      r.append(
        Row(
          id: "tmux", title: "tmux 3.2 or newer",
          state: .fix("\(out) is older than 3.2: the agent will stop when Talos quits. Update tmux (brew upgrade tmux).")))
    } else {
      r.append(
        Row(
          id: "tmux", title: "tmux 3.2 or newer",
          state: .fix("Not found: the agent will stop when Talos quits. Install tmux (brew install tmux) to keep it running.")))
    }
    r.append(
      i.bridgeEnvPresent
        ? Row(id: "bridge", title: "Bridge settings (bridge.env)", state: .ok)
        : Row(id: "bridge", title: "Bridge settings (bridge.env)", state: .fix("Missing. Run talos-app init --relay-url <your relay>.")))
    r.append(trustRow(i))
    if protectedFolder(i.agentDir, home: i.home) != nil {
      r.append(
        Row(id: "folder", title: "Agent folder location", state: .fix("It is under a folder macOS protects. macOS will ask Talos once.")))
    }
    return r
  }

  /// The first-start row. A pane runtime asks for a human's confirmation (the dev-channel dialog); with Main on the SDK there is no pane and no
  /// such question, so the row is done once the SDK host says Main is up and waits for that until then.
  private static func trustRow(_ i: Inputs) -> Row {
    if i.mainOnSdk {
      if i.sdkMainUp { return Row(id: "trust", title: "First start confirmed", state: .ok) }
      return Row(
        id: "trust", title: "First start confirmed",
        state: .unknown(i.setupDone == false ? "Comes after the first step above." : "Not up yet. Nothing for you to answer; Talos checks again."))
    }
    switch i.agentDirTrusted {
    // What Talos can really know is whether a human has confirmed a first start (the dev-channel dialog). It can't see
    // whether Claude trusts a folder, so this row says only what it knows.
    case .some(true): return Row(id: "trust", title: "First start confirmed", state: .ok)
    case .some(false):
      return Row(id: "trust", title: "First start confirmed", state: .fix("Choose \(MacWords.startMyAgent) in the menu bar item if it isn't running, then press the first button in the Talos popup when Claude asks whether it may start with Talos."))
    case .none:
      return Row(
        id: "trust", title: "First start confirmed",
        state: .unknown(
          i.setupDone == false
            ? "Comes after the first step above."
            : "Not started yet. The first time, Claude asks about the folder (answer it in \(MacWords.agentScreenPath)) and whether it may start with Talos (press the first button in the Talos popup)."))
    }
  }

  public static let setupStep =
    "Not set up. Create a new Talos agent, Adopt a Claude Code folder you already use, or Choose a Talos agent folder you have. Nothing starts until you do. To use your own launch command instead, Import it in \(MacSettingsText.setupPath)."

  /// The checklist's trust row from what the config holds: nil before setup (nothing can have been confirmed), else whether a
  /// human has confirmed a first start. This is what makes the row's fix state reachable.
  public static func trust(setupDone: Bool, confirmedAt: String?) -> Bool? { setupDone ? (confirmedAt != nil) : nil }

  /// "Desktop", "Documents" or "Downloads" when the path is inside it.
  public static func protectedFolder(_ path: String, home: String) -> String? {
    let p = PathUtil.expandTilde(path, home: home)
    let h = home.hasSuffix("/") ? String(home.dropLast()) : home
    for f in ["Desktop", "Documents", "Downloads"] where p == "\(h)/\(f)" || p.hasPrefix("\(h)/\(f)/") { return f }
    return nil
  }
}

/// Start at login (DESKTOP-SPEC 6.5): `SMAppService.mainApp` first; when it can't register, a LaunchAgent plist with
/// `RunAtLoad` and no `KeepAlive`. The pieces are pure so they are tested without touching the machine's login items.
public enum LoginItemPlan {
  public enum Service: Equatable, Sendable { case enabled, notRegistered, requiresApproval, notFound }

  public enum Outcome: Equatable, Sendable {
    case registered
    /// Registered but macOS wants the owner to approve it.
    case needsApproval(String)
    /// `SMAppService` can't (an ad-hoc app outside /Applications reports notFound): the LaunchAgent was written instead.
    case fellBackToLaunchAgent
    case failed(String)
  }

  public static let approvalMessage = "Approve Talos in System Settings → General → Login Items."

  public static func outcome(afterRegister s: Service) -> Outcome? {
    switch s {
    case .enabled: return .registered
    case .requiresApproval: return .needsApproval(approvalMessage)
    case .notFound: return .fellBackToLaunchAgent
    case .notRegistered: return nil
    }
  }

  public static func launchAgentLabel(bundleId: String) -> String { bundleId }

  public static func launchAgentPath(home: String, bundleId: String) -> String {
    "\(home)/Library/LaunchAgents/\(bundleId).plist"
  }

  /// `RunAtLoad` true, no `KeepAlive` (a login launch, not a supervisor).
  public static func launchAgentPlist(bundleId: String, executable: String) -> Data? {
    let d: [String: Any] = ["Label": bundleId, "ProgramArguments": [executable], "RunAtLoad": true, "ProcessType": "Interactive"]
    return try? PropertyListSerialization.data(fromPropertyList: d, format: .xml, options: 0)
  }
}
