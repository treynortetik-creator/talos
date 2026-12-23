// Ported from t3code apps/web/src/timestampFormat.ts, commit b4d7803b, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
import Foundation

/// How long a phone's setup code is still good for (T3's `formatExpiresInLabel`; a setup code never lives an hour).
public enum PairingExpiry {
  public static func label(until: Date, now: Date) -> String {
    let left = until.timeIntervalSince(now)
    if left <= 0 { return "Expired" }
    let totalSeconds = Int(left)
    if totalSeconds < 5 { return "Expires in a moment" }
    if totalSeconds < 60 { return "Expires in \(totalSeconds)s" }
    let minutes = totalSeconds / 60
    let seconds = totalSeconds % 60
    return seconds == 0 ? "Expires in \(minutes)m" : "Expires in \(minutes)m \(seconds)s"
  }
}
