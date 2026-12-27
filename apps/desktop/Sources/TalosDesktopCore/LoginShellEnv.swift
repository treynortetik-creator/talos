import Foundation

/// The environment the agent starts with (DESKTOP-SPEC 4.1, review finding 18): the owner's login shell's `env`, minus
/// what only describes the terminal it ran in, plus `desktop.json` `env`, plus `TERM`/`COLORTERM`. So hooks, plugins and
/// the bridge see what they see in Terminal today.
public enum LoginShellEnv {
  public static let marker = "__TALOS_ENV_BEGIN__"
  /// `/bin/zsh -lic '<this>'`. The marker skips anything an interactive rc file prints first.
  public static let shellScript = "printf '%s\\0' \(marker); /usr/bin/env -0"
  public static let timeoutSeconds: Double = 5

  /// The spec's list, plus variables that would make claude or tmux think they are nested.
  public static let denylist: Set<String> = [
    "TERM_PROGRAM", "TERM_PROGRAM_VERSION", "TERM_SESSION_ID", "SHLVL", "PWD", "OLDPWD", "_",
  ]  // Claude Code and tmux markers are `ClaudeEnvScrub`'s.

  /// Never taken from the login shell: a key, a provider or an address that Claude would use instead of the owner's plan. desktop.json `env`
  /// can still set one. The twin of BILLING_ENV (claude-env.ts).
  public static let billing: Set<String> = [
    "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_AWS_BASE_URL", "ANTHROPIC_BEDROCK_BASE_URL",
    "ANTHROPIC_BEDROCK_MANTLE_BASE_URL", "ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_FOUNDRY_BASE_URL", "ANTHROPIC_GOOGLE_CLOUD_BASE_URL",
    "ANTHROPIC_VERTEX_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "AWS_BEARER_TOKEN_BEDROCK",
  ]

  /// Parses `env -0` output that follows the marker. nil when the marker is missing (the shell failed or timed out).
  public static func parse(_ data: Data) -> [String: String]? {
    let bytes = [UInt8](data)
    let m = [UInt8](marker.utf8) + [0]
    guard let start = find(m, in: bytes) else { return nil }
    var out: [String: String] = [:]
    var field: [UInt8] = []
    for b in bytes[(start + m.count)...] {
      if b == 0 {
        add(field, to: &out)
        field.removeAll(keepingCapacity: true)
      } else {
        field.append(b)
      }
    }
    add(field, to: &out)
    return out
  }

  static func add(_ field: [UInt8], to out: inout [String: String]) {
    guard !field.isEmpty, let s = String(bytes: field, encoding: .utf8), let eq = s.firstIndex(of: "="),
      eq != s.startIndex
    else { return }
    out[String(s[..<eq])] = String(s[s.index(after: eq)...])
  }

  static func find(_ needle: [UInt8], in hay: [UInt8]) -> Int? {
    guard needle.count <= hay.count else { return nil }
    var i = 0
    while i + needle.count <= hay.count {
      if hay[i] == needle[0], Array(hay[i..<(i + needle.count)]) == needle { return i }
      i += 1
    }
    return nil
  }

  /// What a worker launch sets for itself (`WorkerSpec`): the claude.ai connectors switch and the no-channel state dirs. Leaked into the app's
  /// environment (`install.sh` run from a thread session) they would reach Main. The owner's own state dirs stay; `desktop.json` can set
  /// any of them on purpose, after this.
  static func isWorkerChannelSwitch(_ name: String, _ value: String) -> Bool {
    if workerSwitchAlways.contains(name) { return true }
    return workerSwitchNoChannel.contains(name) && value.hasSuffix(noChannelSuffix)
  }
  /// The names `isWorkerChannelSwitch` drops whatever their value, those it drops only with the no-channel folder's value, and that value's
  /// end. The launch spec hashes these lists (`WorkerEnvStripRules`): they are the rule, not a copy of it.
  public static let workerSwitchAlways: Set<String> = ["ENABLE_CLAUDEAI_MCP_SERVERS"]
  public static let workerSwitchNoChannel: Set<String> = ["TELEGRAM_STATE_DIR", "IMESSAGE_STATE_DIR"]
  public static let noChannelSuffix = "/workers/_nochannel"

  /// The account this process runs as (its real uid), whatever USER or LOGNAME it inherited. nil only when the system has no entry for it.
  public static var processAccount: String? {
    guard let pw = getpwuid(getuid()) else { return nil }
    let name = String(cString: pw.pointee.pw_name)
    return name.isEmpty ? nil : name
  }

  /// shell env − denylist − `billing` − inherited Claude Code markers (`ClaudeEnvScrub`), USER and LOGNAME set to `processAccount`, then `overrides` (desktop.json `env`) on
  /// top, then TERM and COLORTERM. THE one place every launch path builds the agent's environment.
  /// `bundledTools`: the app's own bun and tmux folder, added to the end of the PATH (a Mac's own copies come first); the owner's `PATH` in
  /// `overrides` still replaces the whole thing. `appBundle`: this app's folder, set as `TALOS_APP_BUNDLE` (nil: the key is removed). `appPython`: the app's own python, see above.
  public static func build(
    shellEnv: [String: String], overrides: [String: String], bundledTools: String? = BundledTools.dir, appBundle: String? = AppBundle.path,
    appPython: String? = BundledPython.current
  ) -> [String: String] {
    var env = ClaudeEnvScrub.scrub(shellEnv.filter { !denylist.contains($0.key) && !billing.contains($0.key) && !isWorkerChannelSwitch($0.key, $0.value) })
    if let p = BundledTools.appending(toPath: env["PATH"], dir: bundledTools) { env["PATH"] = p }
    // #1567: a sudo or su shell hands down another account's name, and Claude Code finds its sign-in by `$USER`; desktop.json still wins
    if let account = processAccount { env["USER"] = account; env["LOGNAME"] = account }
    for (k, v) in overrides where !ClaudeEnvScrub.isSessionMarker(k) { env[k] = v }
    // the app's own folder (`AppBundle`), never a value from the shell or desktop.json: with none (Linux, a dev build) the key is gone
    env[AppBundle.envKey] = appBundle
    // the app's own python (`BundledPython`): TALOS_PYTHON and its folder first on PATH, after everything above so neither a login profile
    // nor a PATH pinned in desktop.json takes it from the front. nil (a dev build): the owner's PATH and variables as they are.
    env = BundledPython.apply(to: env, python: appPython)
    env["TERM"] = "xterm-256color"
    env["COLORTERM"] = "truecolor"
    return env
  }

  /// Looks `name` up on `PATH` (no shell). Absolute or relative paths with a `/` are returned when executable.
  public static func which(_ name: String, path: String?, isExecutable: (String) -> Bool) -> String? {
    if name.contains("/") { return isExecutable(name) ? name : nil }
    for dir in (path ?? "").split(separator: ":") where !dir.isEmpty {
      let candidate = "\(dir)/\(name)"
      if isExecutable(candidate) { return candidate }
    }
    return nil
  }
}
