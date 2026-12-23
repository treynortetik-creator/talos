import Foundation

/// A guard hook in the agent folder's own settings that points at a program that is gone.
public struct StaleFolderHook: Equatable, Sendable {
  /// Relative to the agent folder, e.g. `.claude/settings.local.json`.
  public var file: String
  public var event: String
  public var command: String
  /// The first program the hook needs that is not there, in plain words ("the program at /x/bun").
  public var missing: String
  public init(file: String, event: String, command: String, missing: String) {
    (self.file, self.event, self.command, self.missing) = (file, event, command, missing)
  }
}

/// Main starts with no `--setting-sources`, so the agent folder's `.claude/settings.json` and `settings.local.json` load besides the
/// guards' own file. A guard hook an older install wrote there, naming a bun or a checkout that is gone, denies every tool call for good
/// ("restarting…" with nothing restarting). The guards' refresh never read these two files; this does, read-only. The repair
/// (`talos-app repair-agent-folder`) is what removes a hook; the app only finds it and says so. This reader is a SUBSET of the bridge's own
/// `stale-hooks.ts` (the list `repair-agent-folder --json` gives as `stale_hooks`): it knows only the guard hook in the form `guards/install.ts`
/// writes, with its bun or `cli.ts` gone. The repair finds more (kit hooks, scripts that are gone), and what it removes is what the Update
/// shows; a hook this misses is not a sign the folder is fine.
public enum AgentFolderHooks {
  public static let files = [".claude/settings.json", ".claude/settings.local.json"]

  public static func stale(
    agentDir: String, read: (String) -> Data? = { FileManager.default.contents(atPath: $0) },
    isExecutable: (String) -> Bool = { FileManager.default.isExecutableFile(atPath: $0) },
    exists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }
  ) -> [StaleFolderHook] {
    var out: [StaleFolderHook] = []
    for f in files {
      for p in GuardsRefresh.hookPins(settings: read(agentDir + "/" + f)) {
        let missing: String
        if !isExecutable(p.bun) {
          missing = "the program at \(p.bun)"
        } else if !exists(p.cli) {
          missing = "the file \(p.cli)"
        } else {
          continue
        }
        let hook = StaleFolderHook(file: f, event: p.event, command: p.command, missing: missing)
        if !out.contains(hook) { out.append(hook) }
      }
    }
    return out
  }

  /// What changes when the hooks change: the same text means the owner was already told.
  public static func key(_ hooks: [StaleFolderHook]) -> String { hooks.map { "\($0.file)|\($0.event)|\($0.command)" }.joined(separator: "\n") }

  /// The owner's line, in plain words. Only a hook that runs before a tool blocks tool calls; any other event's hook only fails.
  public static func line(_ hooks: [StaleFolderHook]) -> String {
    let names = Array(Set(hooks.map { ($0.file as NSString).lastPathComponent })).sorted()
    let what = names.count == 1 ? names[0] : names.joined(separator: " and ")
    let blocks = hooks.contains { $0.event == "PreToolUse" }
    return "Your agent folder has an old Talos guard setting in \(what) that needs \(hooks[0].missing), and it is not there"
      + (blocks ? ", so the agent\u{2019}s tool calls are blocked. " : ", so that setting fails each time it runs. ")
      + "Press Use a folder I already have\u{2026} in \(MacSettingsText.connectionPath), choose your agent folder again and press Connect or Update it on the card that follows: "
      + "Talos removes the old setting and keeps a copy of the file."
  }
}
