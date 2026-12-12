import Foundation

/// The optional guards that `talos-app install-guards` writes to `<talosHome>/guards/settings.json`: a PreToolUse hook and
/// permission deny rules. Claude Code reads one `--settings` per run, so a launch that already carries its own settings
/// gets the guards merged into them (workers, hand-opened sessions) or is told they are off (the main session).
public enum GuardsSettings {
  public static func path(talosHome: String) -> String { talosHome + "/guards/settings.json" }

  public enum Loaded {
    case absent
    case rules(hooks: Any?, permissions: Any?)
    /// The file is there but is not a JSON object: the guards are installed and cannot be applied.
    case unreadable
  }

  public static func load(
    talosHome: String, read: (String) -> Data? = { FileManager.default.contents(atPath: $0) }
  ) -> Loaded {
    guard let data = read(path(talosHome: talosHome)) else { return .absent }
    // read as Claude Code reads it for main (the last of two same-named keys wins): the worker gets the hooks and rules main has
    guard let obj = SettingsJSON.object(data) else { return .unreadable }
    return .rules(hooks: obj["hooks"], permissions: obj["permissions"])
  }

  /// `settings` with the guards' `hooks` and `permissions` added; nil when the file exists but cannot be read.
  public static func merged(
    _ settings: [String: Any], talosHome: String, read: (String) -> Data? = { FileManager.default.contents(atPath: $0) }
  ) -> [String: Any]? {
    switch load(talosHome: talosHome, read: read) {
    case .absent: return settings
    case .unreadable: return nil
    case .rules(let hooks, let permissions):
      var out = settings
      if let hooks { out["hooks"] = hooks }
      if let permissions { out["permissions"] = permissions }
      return out
    }
  }

  /// The main session's args: the guards' file added as `--settings` when installed. When the configured args already carry
  /// a `--settings`, they are left alone and `warning` says the guards are off for this launch.
  public static func applying(
    to args: [String], talosHome: String, fileExists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }
  ) -> (args: [String], warning: String?) {
    let file = path(talosHome: talosHome)
    guard fileExists(file) else { return (args, nil) }
    if args.contains(where: { $0 == "--settings" || $0.hasPrefix("--settings=") }) {
      return (args, "guards installed (\(file)) but the launch args already include --settings: the guards are NOT active")
    }
    return (args + ["--settings", file], nil)
  }

  /// Main's own launch file when the guards are installed: the guards' settings with Claude Code's computer use denied added.
  /// It sits beside the guards' file, so a `/` rule in it means what it meant there.
  public static func mainLaunchPath(talosHome: String) -> String { talosHome + "/guards/main-launch.json" }

  /// What every miss below ends with; the Supervisor tells the owner's phone once when a launch carries it (review R1-4).
  public static let notDenied = "Claude Code's own computer use is NOT turned off for main"

  /// The owner's phone line when Main started without the deny: once per Supervisor run.
  public static let notDeniedPhoneLine =
    "Talos couldn't add the rule that turns off Claude Code's own computer use to Main's start. If Claude Code asks for screen access, say no; Talos's screen tools work without it."

  /// Said once per run when the extra lock leaves stored Always allow path edit rules out (the supervisor tells it; OsSandboxFolder holds the words).
  public static var pathEditOffLine: String { OsSandboxFolder.pathEditOffLine }

  /// What the owner is told, once per run, when Main's own `--settings` leaves the extra lock off for Main.
  public static let lockNotAppliedToMainLine =
    "The extra lock isn't applied to Main while its launch arguments include --settings; remove --settings from them, then restart Main."

  /// The stored rules a locked session gets: the edit rules that name a path are left out (they would make that path a sandbox write root).
  public static func lockedAlwaysRules(_ rules: [String], lockOn: Bool) -> [String] {
    OsSandboxFolder.lockedAlwaysRules(rules, lockOn: lockOn)
  }

  /// The deny as command-line permission rules: Claude Code adds `--disallowedTools` to every settings source (a tool denied at
  /// any level stays denied), and `mcp__<server>` covers every tool of that server and takes them out of the agent's context.
  public static var disallowedToolsArgs: [String] { ["--disallowedTools"] + WorkerMcp.alwaysDenied.map { "mcp__" + $0 } }

  /// `settings` with every name in `WorkerMcp.alwaysDenied` in its `deniedMcpServers` (a union: what was there stays).
  public static func denyingComputerUse(_ settings: [String: Any]) -> [String: Any] {
    var obj = settings
    var denied = (obj["deniedMcpServers"] as? [Any]) ?? []
    for n in WorkerMcp.alwaysDenied where !denied.contains(where: { ($0 as? [String: Any])?["serverName"] as? String == n }) {
      denied.append(["serverName": n])
    }
    obj["deniedMcpServers"] = denied
    return obj
  }

  /// `settings` with Claude Code's harmless one-time notices turned off (issue 1439, as for a thread session: `WorkerSpec.quietNoticeSettings`), each key
  /// only when the settings do not already say something for it, so a value in the guards' file stays. The owner's own `--settings` is never touched.
  /// A key in `owned` is left out too: the owner's own settings set it, and `--settings` outranks them. The twin of `quietingNotices` in guards/main-launch.ts.
  public static func quietingNotices(_ settings: [String: Any], owned: Set<String> = []) -> [String: Any] {
    settings.merging(WorkerSpec.quietNoticeSettings.filter { !owned.contains($0.key) }) { mine, _ in mine }
  }

  /// The quiet keys the owner's own user settings (`<claudeDir>/settings.json`) already set, so Main, his interactive session, never has them
  /// replaced. Read only; a file that is missing or not JSON sets none.
  public static func ownerQuietKeys(claudeDir: String, read: (String) -> Data?) -> Set<String> {
    guard let data = read(claudeDir + "/settings.json"), let o = SettingsJSON.object(data) else { return [] }
    return Set(WorkerSpec.quietNoticeSettings.keys.filter { o[$0] != nil })
  }

  /// The main session's args: one `--settings` (Claude Code reads one) that turns Claude Code's own computer use off
  /// (`WorkerMcp.alwaysDenied`; Talos's screen tools replace it) and carries the guards when installed. With the guards, their
  /// settings plus the deny are written to `mainLaunchPath` and that file is passed; without, the deny is passed as JSON text.
  ///
  /// The flag goes FIRST, so the session flag stays last (the restart and adopt checks read it there) and nothing the owner put
  /// at the end (a `--` and a prompt) can swallow it. When the owner's args already carry a `--settings`, theirs stays exactly
  /// where and what it is (review R2-4: a copy would change what its relative paths mean and stop later edits reaching Main);
  /// the deny goes in as `--disallowedTools` right before it, and the guards stay off for that launch, with a warning. When the
  /// guards' file cannot be read or the merged one written, the guards' file goes in as before, so the guards are never dropped
  /// for the deny's sake, and the warning ends with `notDenied` (the Supervisor tells the phone).
  ///
  /// Main's granted "Always allow" rules (`WorkerAlwaysRules`, scope `main`), read from `talosHome` at each start, join
  /// `permissions.allow`, and the finished settings must hold exactly the guards' allow rules and those; otherwise none of them is
  /// added (Main then asks) and a warning says why. Where no settings text of Talos's carries them (the owner's own `--settings`, a
  /// guards file that cannot be read or a launch file that cannot be written), the flag-safe ones go in as `--allowedTools`, always
  /// followed by another option, which ends the list.
  ///
  /// With the OS sandbox switch on (`sandbox`, a closure the caller gives only then: it runs the preflight and builds the pieces, OsSandbox.swift),
  /// the sandbox block and its environment ride in the same one settings text. A launch that cannot carry it does not start (`refusal`: the
  /// preflight's line, or the settings file that could not be made), and the owner's own `--settings` is left alone with a warning that the lock
  /// is not active, as for the guards (os-sandbox.ts in main-launch.ts is the twin).
  public static func applyingToMain(
    to args: [String], talosHome: String, cwd: String? = nil,
    sandbox: (() -> OsSandbox.Prepared)? = nil,
    mcp: ((_ ownerArgs: [String]) -> McpLaunch)? = nil,
    notice: ((String) -> Void)? = nil,
    read: (String) -> Data? = { FileManager.default.contents(atPath: $0) },
    write: (Data, String) throws -> Void = { try AtomicFile.write($0, to: $1) },
    nyx: NyxEntry.Env? = nil,
    ownerClaudeDir: String? = nil
  ) -> (args: [String], warnings: [String], refusal: String?) {
    let file = path(talosHome: talosHome)
    let guards = read(file)
    // Claude Code's config folder (nil: not asked, so no key is held back)
    let owned = ownerClaudeDir.map { ownerQuietKeys(claudeDir: $0, read: read) } ?? []
    let launch = mainLaunchPath(talosHome: talosHome)
    let allowFlags = { () -> [String] in
      let rules = WorkerAlwaysRules.mainRules(talosHome: talosHome, asFlags: true)
      return rules.isEmpty ? [] : ["--allowedTools"] + rules
    }
    let encode = { (o: [String: Any]) in try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys, .withoutEscapingSlashes]) }
    // only the owner's flags count: past the first `--` every word is the prompt (review R3-4)
    let flags = args.prefix(while: { $0 != "--" })
    if let i = flags.firstIndex(where: { $0 == "--settings" || $0.hasPrefix("--settings=") }) {
      var w: [String] = []
      if guards != nil { w.append("guards installed (\(file)) but the launch args already include --settings: the guards are NOT active") }
      if sandbox != nil { w.append("the launch args already include --settings: \(sandboxNotOn)") }
      // Main still starts as it does today; with the lock on the owner is told the lock is not applied to it (told once per run by the caller)
      if sandbox != nil { notice?(lockNotAppliedToMainLine) }
      // right before their --settings, so the next word is an option and the rule list ends there
      var out = args
      out.insert(contentsOf: allowFlags() + disallowedToolsArgs, at: i)
      return (out, w, nil)
    }
    // the lock's own files (its MCP file, its launcher) are protected from Main's file tools by the guards' deny rules: with none, Main does not start
    if sandbox != nil, guards == nil { return (args, [], needsGuardsLine) }
    var pieces: OsSandbox.Pieces?
    if let sandbox {
      switch sandbox() {
      case .refused(let why): return (args, [], why)
      case .ready(let p): pieces = p
      }
    }
    // with the lock on: Claude Code reads only Talos's own MCP file (the flags go right after `--settings`; the owner's own are folded into the file)
    var mcpFlags: [String] = []
    var launchArgs = args
    var lockDeny: [String] = []
    if pieces != nil, let mcp {
      switch mcp(args) {
      case .refused(let why): return (args, [], why)
      case .ready(let flags, let rest, let deny): (mcpFlags, launchArgs, lockDeny) = (flags, rest, deny)
      }
    }
    // with the lock off Main reads the owner's own MCP config; Nyx, for an approved Main, is one more file beside it (not strict, so it adds)
    let nyxFlags = pieces == nil ? nyxMainFlags(talosHome: talosHome, nyx: nyx, write: write) : []
    let carrying = { (o: [String: Any]) in pieces.map { OsSandbox.with(o, $0) } ?? o }
    var obj: [String: Any] = [:]
    if let guards {
      guard let o = SettingsJSON.object(guards) else {
        let why = "the guards' file cannot be read: \(notDenied)"
        // with the switch on, a launch that cannot carry the sandbox does not start
        if pieces != nil { return (args, [], "\(why); and \(sandboxNotOn), so Main is not started") }
        return (allowFlags() + ["--settings", file] + args, [why], nil)
      }
      obj = o
    }
    // with the lock on, Main's file tools may not edit the files the lock reads the owner's servers from (a server added there would be read at the next start)
    if !lockDeny.isEmpty {
      guard let withDeny = WorkerFence.adding(deny: lockDeny, to: obj) else { return (args, [], "the guards' file cannot take the extra lock's edit rules; and \(sandboxNotOn), so Main is not started") }
      obj = withDeny
    }
    // Main not approved for Nyx: its tools are denied (an approved Main gets the entry instead, and the two read tools allowed below)
    if guards != nil, !NyxEntry.isApproved(talosHome: talosHome, agent: "main"), let withNyx = WorkerFence.adding(deny: [NyxEntry.deny], to: obj) { obj = withNyx }
    // with the lock on, an edit rule that names a path is not passed on: it would make that path a sandbox write root
    let alwaysAll = WorkerAlwaysRules.mainRules(talosHome: talosHome)
    let always = lockedAlwaysRules(alwaysAll, lockOn: pieces != nil)
    let pathRulesOff = always.count < alwaysAll.count
    var settings = carrying(quietingNotices(denyingComputerUse(obj), owned: owned))
    var warnings: [String] = []
    if !always.isEmpty {
      let expected = WorkerAlwaysRules.allowStrings(obj["permissions"]) + always
      let allowing = WorkerAlwaysRules.adding(always, to: obj).map { carrying(quietingNotices(denyingComputerUse($0), owned: owned)) }
      let problem = allowing.map { WorkerAlwaysRules.allowProblem($0, expected: expected) } ?? "permissions.allow is not a list of rules"
      if let allowing, problem == nil {
        settings = allowing
      } else {
        warnings.append("the kept Always allow rules are NOT applied to main: \(problem ?? "")")
      }
    }
    guard let data = encode(settings) else {
      let why = "the main settings could not be made: \(notDenied)"
      if pieces != nil { return (args, [], "\(why); and \(sandboxNotOn), so Main is not started") }
      return (guards == nil ? args : allowFlags() + ["--settings", file] + args, [why], nil)
    }
    guard guards != nil else { return (["--settings", String(decoding: data, as: UTF8.self)] + mcpFlags + nyxFlags + launchArgs, warnings, nil) }
    do { try write(data, launch) } catch {
      let why = "\(launch) could not be written (\(error)): \(notDenied)"
      if pieces != nil { return (args, [], "\(why); and \(sandboxNotOn), so Main is not started") }
      return (allowFlags() + ["--settings", file] + args, [why], nil)
    }
    if pathRulesOff { notice?(pathEditOffLine) }
    return (["--settings", launch] + mcpFlags + nyxFlags + launchArgs, warnings, nil)
  }

  /// `--mcp-config=<home>/guards/nyx-main.json` for Main's Nyx entry (the file written fresh), or nothing when Main is not approved for Nyx, the
  /// entry cannot be made, or the file cannot be written. No `--strict-mcp-config`: the file adds to the servers Claude Code already has.
  static func nyxMainFlags(talosHome: String, nyx: NyxEntry.Env?, write: (Data, String) throws -> Void) -> [String] {
    guard let entry = NyxEntry.build(talosHome: talosHome, agent: "main", trusted: nyx?.trusted, writable: nyx?.writable) else { return [] }
    let file = talosHome + "/guards/" + NyxEntry.mainFile
    do { try write(Data(NyxEntry.mainFileText(entry).utf8), file) } catch { return [] }
    return ["--mcp-config=" + file]
  }

  /// What the MCP step of Main's start gives back with the lock on: a refusal, or the flags to add after `--settings` and the owner's arguments without his own
  /// `--mcp-config` and `--strict-mcp-config` (folded into Talos's file).
  public enum McpLaunch {
    case refused(String)
    /// `deny`: permission rules the lock adds to Main's (no edit of the files its servers are read from).
    case ready(flags: [String], args: [String], deny: [String] = [])
  }

  /// Why Main is not started with the extra lock on and no guards installed.
  public static let needsGuardsLine =
    "the extra lock needs the guards installed (without them nothing keeps an agent from editing the lock's own files), so Main is not started; install the guards from Settings, then start again"

  /// The words that say why the extra lock on protected files (the OS sandbox) is not on for a launch that has the switch on.
  public static let sandboxNotOn = "the extra lock on protected files (OS sandbox) is NOT active"
}
