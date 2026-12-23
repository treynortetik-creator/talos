import AppKit
import SwiftUI
import TalosDesktopCore

/// What the menu bar shows for Talos: the head for the current state, or the word when its pictures are missing. It is its own
/// view so that IT observes the status coordinator: the App scene must not, because every change of what the App observes makes
/// SwiftUI rebuild the menu at the top of the screen (`MenuSceneSourceTests`).
struct MenuBarLabel: View {
  @ObservedObject var status: StatusCoordinator

  var body: some View {
    Group {
      if let image = status.menuBarImage {
        Image(nsImage: image)
      } else {
        Text("Talos")
      }
    }
    .accessibilityLabel(status.summary.icon.menuBarLabel)
  }
}
