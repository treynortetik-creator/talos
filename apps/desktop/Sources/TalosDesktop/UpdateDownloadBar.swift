// Ported from t3code apps/web/src/components/sidebar/DesktopUpdateStatusIcon.tsx, commit 6e864a17b24898fb91aee5dcb0ef145659c26111, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// (DesktopUpdateDownloadingIcon: a faint track, a round-ended fill, a 300 ms ease that Reduce Motion turns off). T3 bends it round an icon;
// here it is a straight bar, as the update window has the room.
import SwiftUI

/// How much of the update has been downloaded. Drawn in the window's own fixed colours, so it reads the same in light and dark appearance.
struct UpdateDownloadBar: View {
  /// 0 to 1.
  var fraction: Double
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    GeometryReader { g in
      ZStack(alignment: .leading) {
        Capsule().fill(UpdatePalette.ink.opacity(0.22))
        Capsule().fill(UpdatePalette.accent).frame(width: g.size.width * CGFloat(fraction))
      }
    }
    .frame(height: 6)
    .animation(reduceMotion ? nil : .easeOut(duration: 0.3), value: fraction)
    .accessibilityHidden(true)  // the line under it says the percent in words
  }
}
