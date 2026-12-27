import SwiftUI
import WidgetKit

/// The Home Screen's widgets, in an extension of their own for one reason: its Data Protection entitlement (project.yml) makes iOS draw
/// their placeholder, which holds no words, wherever a locked phone shows them (left of the Lock Screen, StandBy), whatever "Allow Access
/// When Locked" says. Beside the Lock Screen box it would hide that box too.
@main
struct TalosHomeWidgetBundle: WidgetBundle {
    var body: some Widget {
        HomeAgentWidget()
        HomeTodayWidget()
        HomeListWidget()
    }
}
