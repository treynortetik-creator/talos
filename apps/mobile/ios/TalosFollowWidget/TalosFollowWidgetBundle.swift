import SwiftUI
import WidgetKit

/// The widget extension of the Lock Screen box. The Home Screen has one of its own (TalosHomeWidget), closed on a locked phone.
@main
struct TalosFollowWidgetBundle: WidgetBundle {
    var body: some Widget {
        TalosFollowLiveActivity()
    }
}
