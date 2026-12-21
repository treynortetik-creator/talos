import Foundation

/// The check made before the app stops Main's pane for the SDK (#1814). The SDK child gets its Claude config folder (`CLAUDE_CONFIG_DIR`) from
/// `sdk-host/login-env.json`; the pane has the one it was started with. A different folder is another account's sign-in and conversations,
/// and a folder that is not there cannot hold the conversation, so either one refuses the switch and the pane keeps running. A pane whose own
/// environment is not known (one adopted from an earlier run) is refused too: guessing could run Main under the wrong account.
/// Pure: the supervisor hands in what it read. The twin of the bridge's `configDirRefusal` (apps/bridge/src/supervisor/main-sdk-config-dir.ts).
public enum SdkMainSwitchCheck {
  /// The folder the SDK child would get: `CLAUDE_CONFIG_DIR` in login-env.json. Empty, a missing key and an unreadable file all mean none
  /// (Claude Code reads an empty value as unset, and the bridge reads the file the same way).
  public static func sdkFolder(loginEnv: Data?) -> String? {
    guard let loginEnv, let o = (try? JSONSerialization.jsonObject(with: loginEnv)) as? [String: Any], let v = o["CLAUDE_CONFIG_DIR"] as? String, !v.isEmpty
    else { return nil }
    return v
  }

  /// A path as a comparison key: no trailing slashes.
  static func key(_ p: String?) -> String? {
    guard let p, !p.isEmpty else { return nil }
    var k = p
    while k.count > 1, k.hasSuffix("/") { k.removeLast() }
    return k
  }

  /// The pane's environment is not known, so the switch cannot be shown safe.
  public static let unknownPaneLine = "Main stays on Terminal: Talos cannot tell which Claude folder the running Terminal uses, so it cannot be sure the SDK would use the same account. Restart Main on Terminal, then switch again."

  /// Why the switch must not go ahead; nil when it may. `pane`: the folder the running pane was started with, `sdk`: the one the child would get.
  /// `exists`: whether a named folder is a directory (a relative one is looked for from the agent folder by the caller).
  public static func refusal(pane: String?, sdk: String?, exists: (String) -> Bool) -> String? {
    func name(_ p: String?) -> String { p ?? "the default one" }
    guard key(pane) == key(sdk) else {
      return "Main stays on Terminal: it uses the Claude folder \(name(pane)), but the SDK would use \(name(sdk)), which holds another account's settings and conversations. Make them the same, then switch again."
    }
    if let sdk, !exists(sdk) {
      return "Main stays on Terminal: the Claude folder \(sdk) is not there, so the SDK could not find your conversation. Put the folder back, then switch again."
    }
    return nil
  }

  /// Said once when the SDK gave up and Main went back to its pane: one thing, with the reason when the helper gave one.
  /// A start that failed says "could not start"; any other stop is the SDK that started and then stopped, and says so.
  public static func fellBackLine(reason: String, note: String?) -> String {
    let why = note.map { ": " + $0.trimmingCharacters(in: CharacterSet(charactersIn: ". ")) } ?? ""
    return "Main is back on Terminal because the SDK \(reason == "start_failed" ? "could not start" : "stopped")\(why)."
  }

  /// #1806: the switch waits because the background helper is on older code and could not be restarted. Said once; the pane keeps Main and the check is made again.
  public static let helperRefusedLine = "Main stays on Terminal because the background helper runs older code than this app and could not be restarted. Talos tries again."

  /// #1806: the helper is on older code and an SDK turn is running; the switch goes on when it ends. Said once, after the wait has gone on for a while.
  public static let helperBusyLine = "Main stays on Terminal for now: the background helper runs older code and an SDK turn is still running. It switches when that turn ends."

  /// The stops of the helper that end Main's SDK for good (`SdkMainStop.failures`, and the clean-exit loop): the app falls back to the pane.
  /// Not `crashed_no_auto_restart`: the owner turned auto-restart off, so a crash that stays stopped is what they asked for.
  public static let giveUpReasons: Set<String> = SdkMainStop.failures.union(["clean_exit_loop"])
}
