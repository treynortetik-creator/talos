import SwiftUI
import WidgetKit

/// The Home Screen's widget, in an extension of its own for one reason: its Data Protection entitlement (project.yml) makes iOS draw
/// its placeholder, which holds no words, wherever a locked phone shows it (left of the Lock Screen, StandBy), whatever "Allow Access
/// When Locked" says. Beside the Lock Screen box it would hide that box too.
@main
struct TalosHomeWidgetBundle: WidgetBundle {
    var body: some Widget {
        HomeAgentWidget()
    }
}
