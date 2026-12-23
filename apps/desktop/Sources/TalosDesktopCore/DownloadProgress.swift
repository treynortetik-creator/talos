// Ported from t3code apps/desktop/src/updates/DesktopUpdates.ts, commit 6e864a17b24898fb91aee5dcb0ef145659c26111, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// (handleDownloadProgress, shouldBroadcastDownloadProgress). T3 tells its window every tenth percent; Talos every whole one, so a slow
// download is seen to move, and it also counts a download whose size is not known.

/// How far an update's download has come.
public struct DownloadProgress: Equatable, Sendable {
  public var received: Int
  /// The size of the whole file; nil when it is not known.
  public var total: Int?

  public init(received: Int, total: Int?) {
    self.received = max(0, received)
    self.total = total.flatMap { $0 > 0 ? $0 : nil }
  }

  /// 0 to 1; nil when the size is not known.
  public var fraction: Double? {
    guard let total else { return nil }
    return min(1, Double(received) / Double(total))
  }

  /// Whole percent, rounded down: 100 is only ever the whole file.
  public var percent: Int? { total.map { min(received, $0) * 100 / $0 } }

  private static let megabyte = 1_000_000
  private static func megabytes(_ bytes: Int) -> Int { (bytes + megabyte / 2) / megabyte }

  /// "40% done (48 of 120 MB)." or, when the size is not known, "48 MB so far."
  public var line: String {
    guard let total, let percent else { return "\(Self.megabytes(received)) MB so far." }
    return "\(percent)% done (\(Self.megabytes(min(received, total))) of \(Self.megabytes(total)) MB)."
  }

  /// Whether the window is told: at each new whole percent, or each new megabyte when the size is not known.
  public func isNews(after old: DownloadProgress?) -> Bool {
    guard let old, old.total == total else { return true }
    if let percent { return percent != old.percent }
    return received / Self.megabyte != old.received / Self.megabyte
  }
}
