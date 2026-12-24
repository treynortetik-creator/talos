import SwiftUI
import WidgetKit

/// The widget extension holds only the Lock Screen box: no Home Screen widget, no control.
@main
struct TalosFollowWidgetBundle: WidgetBundle {
    var body: some Widget {
        TalosFollowLiveActivity()
    }
}
