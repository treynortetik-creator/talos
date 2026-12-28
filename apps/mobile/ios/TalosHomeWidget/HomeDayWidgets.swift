import SwiftUI
import TalosPushCore
import WidgetKit

// The widgets Talos (how the agent is, what needs you) and Today (the next schedules and one thing to tick). Both show the Mac Talos is on.
// Drawn from the last copy this phone holds, so they stand without a connection.

struct HomeDayEntry: TimelineEntry {
    enum Content {
        case day(HomeDay, heardAt: Date, today: (list: String, tick: HomeList.Tick)?, keyId: String, macName: String?)
        /// Signed out, no Mac, or nothing heard yet.
        case closed
        /// What iOS draws on a locked phone (TalosHomeWidgetBundle): no word of anything.
        case locked
    }

    let date: Date
    let content: Content
}

struct HomeDayProvider: TimelineProvider {
    /// As the list: iOS gives a widget about 40 to 70 drawings a day; opening or leaving Talos and a notification ask for one at once.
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
            // the Mac counts as away, a schedule has run, the day ends: drawn at that time also when iOS does not let the widget ask again
            if case .day(let day, let heardAt, _, _, _) = content { dates += day.edges(after: now, heardAt: heardAt) }
            completion(Timeline(entries: dates.map { HomeDayEntry(date: $0, content: content) }, policy: .after(now.addingTimeInterval(Self.every))))
        }
    }

    private static func content() async -> HomeDayEntry.Content {
        guard HomeListSync.current() != nil else { return .closed }
        await HomeListSync.shared.refresh()
        guard let mac = HomeListSync.current() else { return .closed }
        let kept = await HomeListSync.shared.kept(mac)
        guard let day = kept.day, let heardAt = kept.heardAt else { return .closed }
        return .day(day, heardAt: heardAt, today: kept.today, keyId: mac.keyId, macName: mac.name)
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

struct HomeTodayWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: HomeListKeys.todayKind, provider: HomeDayProvider()) { HomeTodayView(entry: $0) }
            .configurationDisplayName("Today")
            .description("What your agent does next, and one thing to tick.")
            .supportedFamilies([.systemMedium])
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
        case .day(let day, let heardAt, _, let keyId, let macName):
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

// MARK: - Today

struct HomeTodayView: View {
    let entry: HomeDayEntry
    @Environment(\.colorScheme) private var scheme
    @Environment(\.redactionReasons) private var redaction

    var body: some View {
        let style = HomeListStyle(dark: scheme == .dark)
        content(style)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .containerBackground(style.ground, for: .widget)
    }

    @ViewBuilder private func content(_ style: HomeListStyle) -> some View {
        switch entry.content {
        case .locked: locked(style)
        case .day where redaction.contains(.privacy): locked(style)
        case .closed:
            VStack(alignment: .leading) {
                Header(title: "Today", note: nil, style: style)
                Spacer(minLength: 0)
                Text(verbatim: "Open Talos to see your day.").font(HomeListStyle.words(14)).foregroundStyle(style.quiet)
            }
        case .day(let day, _, let today, let keyId, let macName): plan(day, today, keyId, macName, style)
        }
    }

    private func plan(_ day: HomeDay, _ today: (list: String, tick: HomeList.Tick)?, _ keyId: String, _ macName: String?, _ style: HomeListStyle) -> some View {
        let away = day.awaySince(at: entry.date)
        let date = entry.date.formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day())
        let runs = day.left(at: entry.date).prefix(2)
        return VStack(alignment: .leading, spacing: 0) {
            Header(title: "Today", note: away.map { "Mac offline since \(since($0, entry.date))" } ?? macName ?? date, style: style).padding(.bottom, 7)
            if runs.isEmpty {
                Text(verbatim: "Nothing more planned today").font(HomeListStyle.words(14)).foregroundStyle(style.quiet).frame(height: 24)
            }
            ForEach(Array(runs.enumerated()), id: \.offset) { _, run in
                HStack(spacing: 10) {
                    Text(verbatim: run.date.map(time) ?? "").font(.system(size: 12, design: .monospaced)).foregroundStyle(style.quiet)
                        .frame(width: 62, alignment: .leading).minimumScaleFactor(0.8)
                    // pale while the Mac is away: the plan stands, but nothing runs until it is back
                    Text(verbatim: run.name).font(HomeListStyle.words(14)).foregroundStyle(away == nil ? style.ink : style.quiet)
                }
                .lineLimit(1)
                .frame(height: 24)
            }
            Spacer(minLength: 0)
            if let today {
                Rectangle().fill(style.line).frame(height: 1).padding(.bottom, 5)
                Toggle(
                    isOn: false,
                    intent: TickHomeListItem(
                        keyId: keyId, list: today.list,
                        tick: .init(element: today.tick.element, item: today.tick.item, text: today.tick.text, done: true))
                ) { Text(verbatim: today.tick.text) }
                .toggleStyle(TickStyle(style: style))
            }
        }
        .widgetURL(FollowCore.homeLink(keyId: keyId, ref: nil))
    }

    private func locked(_ style: HomeListStyle) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Header(title: "Today", note: "Unlock to see", style: style).padding(.bottom, 7)
            ForEach([146.0, 115.0], id: \.self) { width in
                HStack(spacing: 28) {
                    bar(44, style)
                    bar(width, style)
                }
                .frame(height: 24)
            }
            Spacer(minLength: 0)
            Rectangle().fill(style.line).frame(height: 1).padding(.bottom, 8)
            HStack(spacing: 9) {
                Circle().strokeBorder(style.quiet, lineWidth: 1.5).frame(width: 17, height: 17)
                bar(160, style)
            }
        }
        .unredacted()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Today. Unlock to see it.")
    }

    private func bar(_ width: Double, _ style: HomeListStyle) -> some View { Capsule().fill(style.hidden).frame(width: width, height: 8) }
}
