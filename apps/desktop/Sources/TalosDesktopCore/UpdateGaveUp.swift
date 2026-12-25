import Foundation

/// `Talos --update-gave-up`: the one line for the owner when the update's guard (`auto-update-apply.sh --resume`) could not put the
/// previous app back, so no app will start to say it. The words are fixed here and nothing comes from the caller. It speaks only
/// while the guard's own files in `<Talos home>/auto-update` (which sessions may not write) say so, and only once.
public enum UpdateGaveUp {
  public static let argument = "--update-gave-up"
  public static let text =
    "Talos had trouble after its update, and it couldn't go back by itself. If Talos doesn't open on your Mac, please install it again. Your chats are safe."
  static let freshSeconds: TimeInterval = 15 * 60

  /// `default_thread` of `config.json`, else the thread every Talos has.
  public static func thread(config: Data?) -> String {
    CrashPost.readAppConfig(config).defaultThread.flatMap { WorkerSpec.isThreadId($0) ? $0 : nil } ?? SystemPost.fallbackThread
  }

  /// True once per given-up update: `result.json` says `rollback_failed` and the guard's `gave-up` mark is there (an earlier try
  /// writes the same result without the mark). The mark is renamed before anything is sent, so a second run finds none.
  public static func claim(folder: String, now: Date) -> Bool {
    let result = folder + "/result.json"
    let mark = folder + "/gave-up"
    guard ownFresh(result, now: now), ownFresh(mark, now: now), let data = FileManager.default.contents(atPath: result),
      let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], o["why"] as? String == "rollback_failed"
    else { return false }
    return rename(mark, mark + ".said") == 0
  }

  /// A plain file (not a link) of this user, written in the last few minutes.
  private static func ownFresh(_ path: String, now: Date) -> Bool {
    var st = stat()
    guard lstat(path, &st) == 0, st.st_mode & S_IFMT == S_IFREG, st.st_uid == getuid() else { return false }
    return abs(now.timeIntervalSince1970 - TimeInterval(st.st_mtimespec.tv_sec)) <= freshSeconds
  }
}
