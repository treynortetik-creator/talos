import SwiftUI
import TalosPushCore
import WidgetKit

// The widget Talos: how the agent is, and what needs you. It shows the Mac Talos is on.
// Drawn from the last copy this phone holds, so it stands without a connection.

struct HomeDayEntry: TimelineEntry {
    enum Content {
        case day(HomeDay, heardAt: Date, keyId: String, macName: String?)
        /// Signed out, no Mac, or nothing heard yet.
        case closed
        /// What iOS draws on a locked phone (TalosHomeWidgetBundle): no word of anything.
        case locked
    }

    let date: Date
    let content: Content
}

struct HomeDayProvider: TimelineProvider {
    /// iOS gives a widget about 40 to 70 drawings a day; opening or leaving Talos and a notification ask for one at once.
    private static let every: TimeInterval = 30 * 60

    func placeholder(in _: Context) -> HomeDayEntry { HomeDayEntry(date: Date(), content: .locked) }

    func getSnapshot(in _: Context, completion: @escaping (HomeDayEntry) -> Void) {
        Task { completion(HomeDayEntry(date: Date(), content: await Self.content())) }
    }

    func getTimeline(in _: Context, completion: @escaping (Timeline<HomeDayEntry>) -> Void) {
        Task {
            let content = await Self.content()
            let now = Date()
            var dates = [now]
            // the Mac counts as away, the day ends: drawn at that time also when iOS does not let the widget ask again
            if case .day(let day, let heardAt, _, _) = content { dates += day.edges(after: now, heardAt: heardAt) }
            completion(Timeline(entries: dates.map { HomeDayEntry(date: $0, content: content) }, policy: .after(now.addingTimeInterval(Self.every))))
        }
    }

    private static func content() async -> HomeDayEntry.Content {
        guard HomeListSync.current() != nil else { return .closed }
        await HomeListSync.shared.refresh()
        guard let mac = HomeListSync.current() else { return .closed }
        let kept = await HomeListSync.shared.kept(mac)
        guard let day = kept.day, let heardAt = kept.heardAt else { return .closed }
        return .day(day, heardAt: heardAt, keyId: mac.keyId, macName: mac.name)
    }
}

struct HomeAgentWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "TalosHomeAgent", provider: HomeDayProvider()) { HomeAgentView(entry: $0) }
            .configurationDisplayName("Talos")
            .description("How your agent is, and what needs you.")
            .supportedFamilies([.systemSmall])
    }
}

private func time(_ date: Date) -> String { date.formatted(date: .omitted, time: .shortened) }
/// "7:12 AM", and the day in front of it when it was not today.
private func since(_ date: Date, _ now: Date) -> String {
    Calendar.current.isDate(date, inSameDayAs: now) ? time(date) : "\(date.formatted(.dateTime.weekday(.abbreviated))) \(time(date))"
}

private struct Header: View {
    let title: String
    let note: String?
    let style: HomeListStyle

    var body: some View {
        HStack(spacing: 7) {
            HomeMark()
            Text(verbatim: title).font(HomeListStyle.title(14)).foregroundStyle(style.ink)
            Spacer(minLength: 4)
            if let note { Text(verbatim: note).font(HomeListStyle.words(12)).foregroundStyle(style.quiet) }
        }
        .lineLimit(1)
        .minimumScaleFactor(0.8)
    }
}

// MARK: - Talos

struct HomeAgentView: View {
    let entry: HomeDayEntry
    @Environment(\.colorScheme) private var scheme
    @Environment(\.redactionReasons) private var redaction

    var body: some View {
        let style = HomeListStyle(dark: scheme == .dark)
        content(style)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            .containerBackground(style.ground, for: .widget)
    }

    @ViewBuilder private func content(_ style: HomeListStyle) -> some View {
        switch entry.content {
        case .locked: card(nil, style) { small("Unlock to see", style) }.unredacted()
        case .closed: card(nil, style) { small("Open Talos to see your agent.", style) }
        case .day(let day, let heardAt, let keyId, let macName):
            let face = day.face(at: entry.date, heardAt: heardAt)
            if redaction.contains(.privacy) {
                card(nil, style) {
                    if case .needs = face {
                        word("Needs you", style.needs)
                        small("Unlock to see what", style)
                    } else { small("Unlock to see", style) }
                }
                .unredacted()
            } else {
                card(macName, style) { words(face, style) }.widgetURL(FollowCore.homeLink(keyId: keyId, ref: day.ref))
            }
        }
    }

    @ViewBuilder private func words(_ face: HomeDay.Face, _ style: HomeListStyle) -> some View {
        switch face {
        case .needs(let what):
            word("Needs you", style.needs)
            big(what ?? "Open Talos to see what", style)
        case .working(let what):
            word("Working", style.quiet)
            if let what { big(what, style) }
        case .quiet:
            Image("TalosSleep").renderingMode(.original).resizable().scaledToFit().frame(width: 72).accessibilityHidden(true)
            small("Nothing needs you", style)
        case .away(let date):
            big("Your Mac is offline", style, .medium)
            small("Last seen \(since(date, entry.date))", style)
        case .noNews(let date):
            big("No connection", style, .medium)
            small("Last news \(since(date, entry.date))", style)
        }
    }

    private func card(_ macName: String?, _ style: HomeListStyle, @ViewBuilder _ words: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Header(title: "Talos", note: macName, style: style)
            Spacer(minLength: 0)
            words()
        }
    }

    private func word(_ words: String, _ color: Color) -> some View {
        Text(verbatim: words).font(HomeListStyle.words(12).weight(.semibold)).foregroundStyle(color).widgetAccentable()
    }

    private func big(_ words: String, _ style: HomeListStyle, _ weight: Font.Weight = .semibold) -> some View {
        Text(verbatim: words).font(HomeListStyle.words(16).weight(weight)).foregroundStyle(style.ink).lineLimit(3).minimumScaleFactor(0.85)
    }

    private func small(_ words: String, _ style: HomeListStyle) -> some View {
        Text(verbatim: words).font(HomeListStyle.words(13)).foregroundStyle(style.quiet).lineLimit(2)
    }
}

// MARK: - The look

/// The app's own cream and ink (apps/web/src/theme/tokens.css). A tinted or clear Home Screen drops them, and nothing here needs colour to be read.
struct HomeListStyle {
    let dark: Bool
    var ground: Color { dark ? Color(red: 0.110, green: 0.094, blue: 0.082) : Color(red: 0.984, green: 0.957, blue: 0.902) }
    var ink: Color { dark ? Color(red: 0.953, green: 0.902, blue: 0.812) : Color(red: 0.082, green: 0.067, blue: 0.059) }
    var quiet: Color { dark ? Color(red: 0.722, green: 0.651, blue: 0.557) : Color(red: 0.353, green: 0.290, blue: 0.235) }
    /// Orange words mean one thing: it needs you.
    var needs: Color { dark ? Color(red: 0.851, green: 0.412, blue: 0.169) : Color(red: 0.604, green: 0.247, blue: 0.071) }
    static func title(_ size: CGFloat) -> Font { .custom("Cinzel", size: size, relativeTo: .headline).weight(.semibold) }
    static func words(_ size: CGFloat) -> Font { .custom("Inter", size: size, relativeTo: .subheadline) }
}

/// Talos's head, the Lock Screen box's own picture.
struct HomeMark: View {
    var body: some View {
        Image("TalosHead").renderingMode(.original).resizable().frame(width: 18, height: 18)
            .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous)).accessibilityHidden(true)
    }
}
