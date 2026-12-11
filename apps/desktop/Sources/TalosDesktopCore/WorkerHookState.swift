import Foundation

/// The thread-state hook a thread session runs (the kit's thread-state.py): its own live state file, `<agent>/threads/<id>.state.md`,
/// put back in front of it at every start, resume, clear, fork and after a compaction, and its own compaction carry kept apart from
/// Main's. The Linux twin is worker-hook.ts (staging), worker-spec.ts (the command, the settings, the flag) and worker-policy.ts (the
/// allow rules); swift-parity.test.ts holds the two to the same text.
///
/// Staged exactly like the permission hook (WorkerHook.install): the bytes of the app bundle's sealed copy, nothing else. The two files
/// are the hook and the compaction guard it shares its carry with; both come with the helper they import, or none does, and a session
/// with none runs without the hook (today's behaviour, exactly): `TALOS_APP_THREAD_STATE` is set for a session only when its settings
/// register the hook, and `WorkerSpec.validate` holds the two together.
extension WorkerHook {
  /// The hook's file name, and the two files that are staged for it (the second is the compaction guard: with the flag set it does
  /// nothing, which is what stops a thread's compaction overwriting Main's carry).
  public static let stateScriptName = "thread-state.py"
  public static let stateFileNames = [stateScriptName, "compaction-guard.py"]

  /// In a worker's environment (value `1`) exactly when its settings register the thread-state hook.
  public static let threadStateEnv = "TALOS_APP_THREAD_STATE"

  /// Where the hook's bytecode would go: nowhere (`-B` writes none, and none is read from the staged folder beside the script).
  static let stateBytecodeDir = "/nonexistent"

  /// The shell line the hook's clean shell runs: `$0` the copy, `$1` the interpreter, `$2` the mode, `$3` the agent folder, `$4` the
  /// bytecode prefix.
  static let stateCleanLine = "[ -f \"$0\" ] || exit 0; exec \"$1\" -B -X \"pycache_prefix=$4\" -I -S \"$0\" \"$2\" \"$3\""

  /// Where the session's copy of the hook is: beside the permission hook, inside the fenced Talos home.
  public static func stateScript(talosHome: String) -> String { dir(talosHome: talosHome) + "/" + stateScriptName }

  /// The hook's command (`mode`: `inject` or `save`), built like the permission hook's: the copy run by the resolved python3, isolated,
  /// in an EMPTY environment where the role, the thread, the agent folder and the home are written here as text and never the
  /// session's own (a thread folder's settings `env` cannot change whose state it reads). Only XDG_STATE_HOME passes through, as it
  /// picks where the thread's compaction carry is kept, the same folder Main's hooks use.
  public static func stateCommand(script: String, python: String, mode: String, session s: Session, agentDir: String, board: String? = nil) -> String {
    let set = [
      "HOME=\(quote(s.home))", "PATH=/usr/bin:/bin", "LANG=en_US.UTF-8", "TALOS_SESSION_ROLE=worker",
      "TALOS_APP_WORKER_THREAD=\(quote(s.threadId))", "CLAUDE_PROJECT_DIR=\(quote(agentDir))",
    ] + (s.memory ? [] : ["TALOS_THREAD_STATE_OFF=1"]) + (board.map { ["TALOS_APP_THREAD_BOARD=\(quote($0))"] } ?? []) + ["XDG_STATE_HOME=\"${XDG_STATE_HOME-}\""]
    return "f=\(quote(script)); exec /usr/bin/env -i \(set.joined(separator: " ")) /bin/sh -c \(quote(stateCleanLine)) \"$f\" \(quote(python)) \(mode) \(quote(agentDir)) \(quote(stateBytecodeDir))"
  }

  /// True when `settings` run the hook for both events (SessionStart `inject`, PreCompact `save`) from the session's own staged copy.
  /// Only a command that starts with that copy's assignment counts: another script, or the right words elsewhere, is not the hook.
  public static func stateRegistered(settings: [String: Any], talosHome: String) -> Bool {
    let script = stateScript(talosHome: talosHome)
    func runs(_ event: String, _ mode: String) -> Bool {
      guard let list = (settings["hooks"] as? [String: Any])?[event] as? [Any] else { return false }
      return list.contains { entry in
        ((entry as? [String: Any])?["hooks"] as? [Any])?.contains { h in
          guard let c = (h as? [String: Any])?["command"] as? String else { return false }
          return c.hasPrefix("f=\(quote(script)); ") && c.contains(" \(mode) ")
        } ?? false
      }
    }
    return runs("SessionStart", "inject") && runs("PreCompact", "save")
  }

  /// True when every thread-state command in `settings` (the session's own copy, both events) names exactly `board` as the lead's
  /// BOARD.md, or none when `board` is nil: the value is the supervisor's own, so a command that carries another, a second one, or
  /// none where there should be one is not the supervisor's.
  public static func stateBoardMatches(settings: [String: Any], talosHome: String, board: String?) -> Bool {
    let prefix = "f=\(quote(stateScript(talosHome: talosHome))); "
    let want = board.map { " TALOS_APP_THREAD_BOARD=\(quote($0)) XDG_STATE_HOME=" }
    for event in ["SessionStart", "PreCompact"] {
      for entry in (settings["hooks"] as? [String: Any])?[event] as? [Any] ?? [] {
        for h in (entry as? [String: Any])?["hooks"] as? [Any] ?? [] {
          guard let c = (h as? [String: Any])?["command"] as? String, c.hasPrefix(prefix) else { continue }
          let named = c.components(separatedBy: "TALOS_APP_THREAD_BOARD").count - 1
          if let want { if named != 1 || !c.contains(want) { return false } } else if named != 0 { return false }
        }
      }
    }
    return true
  }

  /// The thread's state file as rules name it (`agentDir` is the folder it is in, `dir` the subfolder: `threads` under the agent folder,
  /// `.talos-threads` under a lead's shared folder): the folder as given and as it really is (a link in the path), as written here
  /// (Claude Code matches a rule without regard to case, so a case variant is named too). A folder whose name Claude Code would read as a glob, a quote or a
  /// control character gets none, so the session asks (the safe side), as the Talos-home fence refuses such a home.
  private static func stateRules(agentDir: String, threadId: String, tail: String, dir: String) -> [String] {
    guard WorkerSpec.isThreadId(threadId) else { return [] }
    func trim(_ p: String) -> String {
      var h = p
      while h.count > 1, h.hasSuffix("/") { h.removeLast() }
      return h
    }
    var forms = [trim(agentDir)]
    if let r = realpath(forms[0], nil) {
      let real = trim(String(cString: r))
      free(r)
      if !forms.contains(real) { forms.append(real) }
    }
    let refused = CharacterSet(charactersIn: "*?[]{}()!\\\"'`").union(CharacterSet(charactersIn: "\u{0}"..."\u{1f}")).union(CharacterSet(charactersIn: "\u{7f}"))
    let ok = forms.filter { $0.hasPrefix("/") && $0.rangeOfCharacter(from: refused) == nil }
    // Edit( ) alone: it covers the Write tool too (WorkerFence.tools)
    return ok.map { "Edit(/\($0)/\(dir)/\(threadId).state.md\(tail))" }
  }

  /// The rules that let a thread's session edit its own live state file without a prompt: that exact path, as Edit( ) (it covers Write). No
  /// glob, no folder. Claude Code matches a rule without regard to case, so a case variant of the name is covered too (on a case-sensitive
  /// disk it is a different file, and stays allowed).
  public static func stateAllowRules(agentDir: String, threadId: String, dir: String = "threads") -> [String] {
    stateRules(agentDir: agentDir, threadId: threadId, tail: "", dir: dir)
  }

  /// The matching deny rules, `<file>/*`: the allow rule also names everything under the file (gitignore-style) and Write makes parent
  /// folders. The suffix is `/*`, never `/**`: Claude Code (2.1.330) strips only a trailing `/**` before matching, and a deny of
  /// `<file>/**` then names the file itself (Edit: "File is in a directory that is denied", `sed -i` refused; a deny beats the allow).
  /// `<file>/*` names no file and not `<file>/`, and every child.
  public static func stateDenyRules(agentDir: String, threadId: String, dir: String = "threads") -> [String] {
    stateRules(agentDir: agentDir, threadId: threadId, tail: "/*", dir: dir)
  }

  /// The staged files as the launch spec hashes them: a release that changes either restarts sessions for it, as for the permission hook.
  public static func stateLaunchFiles(_ hook: Installed) -> [String: Data?] {
    [
      "thread-state-hook": hook.stateBytes?[stateFileNames[0]],
      "thread-state-compaction": hook.stateBytes?[stateFileNames[1]],
    ]
  }
}

extension WorkerSpec {
  /// `settings` with the thread-state hook under hooks.SessionStart (`inject`, at start, resume, clear, fork and after a compaction)
  /// and hooks.PreCompact (`save`), next to the hooks already there. nil when the settings' hooks are of a shape these cannot be added
  /// to (never replaced, never skipped: the start is refused).
  public static func withThreadStateHooks(
    _ settings: [String: Any], script: String, python: String, session: WorkerHook.Session, agentDir: String, board: String? = nil
  ) -> [String: Any]? {
    var hooks: [String: Any] = [:]
    if let existing = settings["hooks"] {
      guard let dict = existing as? [String: Any] else { return nil }
      hooks = dict
    }
    func add(_ event: String, mode: String, matcher: String?) -> Bool {
      var list: [Any] = []
      if let had = hooks[event] {
        guard let l = had as? [Any] else { return false }
        list = l
      }
      var entry: [String: Any] = [
        "hooks": [["type": "command", "timeout": 5, "command": WorkerHook.stateCommand(script: script, python: python, mode: mode, session: session, agentDir: agentDir, board: board)]]
      ]
      if let matcher { entry["matcher"] = matcher }
      hooks[event] = list + [entry]
      return true
    }
    guard add("SessionStart", mode: "inject", matcher: "startup|resume|clear|compact|fork"), add("PreCompact", mode: "save", matcher: nil) else {
      return nil
    }
    var out = settings
    out["hooks"] = hooks
    return out
  }

  /// `settings` with the thread-state hooks and the allow rules for its own state file (and the deny rules for what is under it), or
  /// nil when the settings' hooks or permissions are of a shape they cannot be added to.
  static func addingThreadState(
    _ settings: [String: Any], hook: WorkerHook.Installed, session: WorkerHook.Session, talosHome: String, agentDir: String, threadId: String, board: String? = nil,
    rules: (root: String, dir: String)? = nil
  ) -> [String: Any]? {
    guard var out = withThreadStateHooks(
      settings, script: WorkerHook.stateScript(talosHome: talosHome), python: hook.python, session: session, agentDir: agentDir, board: board)
    else { return nil }
    // a lead's state is its BOARD.md: no rule for any state file, its fence is left whole. Any other thread has the rules for its own
    // state file: under the agent folder, or in a lead's folder (`rules`) for a thread that shares it
    if !session.memory { return out }
    let spot = rules ?? (board == nil ? (agentDir, "threads") : nil)
    guard let spot else { return out }
    var perms = out["permissions"] as? [String: Any] ?? [:]
    func union(_ key: String, _ rules: [String]) -> Bool {
      var have: [String] = []
      if let existing = perms[key] {
        guard let list = existing as? [String] else { return false }
        have = list
      }
      for r in rules where !have.contains(r) { have.append(r) }
      perms[key] = have
      return true
    }
    guard union("allow", WorkerHook.stateAllowRules(agentDir: spot.0, threadId: threadId, dir: spot.1)),
      union("deny", WorkerHook.stateDenyRules(agentDir: spot.0, threadId: threadId, dir: spot.1))
    else { return nil }
    out["permissions"] = perms
    return out
  }
}
