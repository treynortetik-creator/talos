// Ported from t3code apps/mobile-nitro/ios/ReactNitroWidgets/HomeWidget.swift (the picker, the timeline, the list rows), HomeWidgetInteractions.swift (the tap), commit e783df70, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
import AppIntents
import SwiftUI
import TalosPushCore
import WidgetKit

// MARK: - Which list

/// One list of one paired Mac. A list that is gone keeps its entry, so its widget says so instead of showing another list.
struct HomeListEntity: AppEntity {
    /// "<keyId>|<list id>"
    let id: String
    let title: String
    let macName: String?

    static let typeDisplayRepresentation: TypeDisplayRepresentation = "List"
    static let defaultQuery = HomeListQuery()

    var displayRepresentation: DisplayRepresentation {
        macName.map { DisplayRepresentation(title: "\(title)", subtitle: "\($0)") } ?? DisplayRepresentation(title: "\(title)")
    }

    static func id(_ mac: HomeListSync.Mac, _ list: String) -> String { "\(mac.keyId)|\(list)" }
}

struct HomeListQuery: EntityQuery {
    private func all() async -> [(mac: HomeListSync.Mac, list: HomeList.List)] {
        var out: [(mac: HomeListSync.Mac, list: HomeList.List)] = []
        for mac in HomeListSync.macs() { out += await HomeListSync.shared.kept(mac).shown.map { (mac, $0) } }
        return out.sorted { $0.list.updatedAt > $1.list.updatedAt }
    }

    private func entity(_ mac: HomeListSync.Mac, _ list: HomeList.List) -> HomeListEntity {
        HomeListEntity(id: HomeListEntity.id(mac, list.id), title: list.title, macName: mac.name)
    }

    func entities(for identifiers: [String]) async throws -> [HomeListEntity] {
        let known = await all().map { entity($0.mac, $0.list) }
        return identifiers.map { id in known.first { $0.id == id } ?? HomeListEntity(id: id, title: "A list that is gone", macName: nil) }
    }

    func suggestedEntities() async throws -> [HomeListEntity] {
        await HomeListSync.shared.refresh()
        return await all().map { entity($0.mac, $0.list) }
    }

    /// What Apple's Add Widget screen starts with: the list the owner just chose in Talos, else the one changed last.
    func defaultResult() async -> HomeListEntity? {
        await HomeListSync.shared.refresh()
        let lists = await all()
        let chosen = HomeListSync.macs().filter { $0.key.chosen != nil }.max { ($0.key.chosenAt ?? .distantPast) < ($1.key.chosenAt ?? .distantPast) }
        let first = lists.first { $0.mac.keyId == chosen?.keyId && $0.list.id == chosen?.key.chosen } ?? lists.first
        return first.map { entity($0.mac, $0.list) }
    }
}

struct HomeListConfiguration: WidgetConfigurationIntent {
    static let title: LocalizedStringResource = "Your list"
    static let description = IntentDescription("Choose a list your agent made for you.")

    @Parameter(title: "List") var list: HomeListEntity?
}

// MARK: - A tap

/// Ticks one item, on the phone at once and on the Mac when it can be reached. It starts nothing and approves nothing.
struct TickHomeListItem: AppIntent {
    static let title: LocalizedStringResource = "Tick an item"
    static let isDiscoverable = false
    /// Not from a locked phone.
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @Parameter(title: "Mac") var keyId: String
    @Parameter(title: "List") var list: String
    @Parameter(title: "Place") var element: Int
    @Parameter(title: "Item") var item: Int
    @Parameter(title: "Words") var text: String
    @Parameter(title: "Done") var done: Bool

    init() {}

    init(keyId: String, list: String, tick: HomeList.Tick) {
        self.keyId = keyId
        self.list = list
        element = tick.element
        item = tick.item
        text = tick.text
        done = tick.done
    }

    func perform() async throws -> some IntentResult {
        await HomeListSync.shared.tap(.init(element: element, item: item, text: text, done: done, at: HomeList.stamp()), list: list, keyId: keyId)
        // iOS draws only the widget that was tapped again: the same item can stand in the other one too
        for kind in [HomeListKeys.widgetKind, HomeListKeys.todayKind] { WidgetCenter.shared.reloadTimelines(ofKind: kind) }
        return .result()
    }
}

// MARK: - Timeline

struct HomeListEntry: TimelineEntry {
    enum Content {
        case list(HomeList.List, keyId: String)
        /// The agent deleted the list.
        case gone
        /// No Mac with a key: signed out, the Mac removed, or a phone not yet unlocked since a restart. Or nothing heard with the key
        /// there is: the server refuses it.
        case closed
        case none
        /// What iOS draws on a locked phone: no word of any list.
        case locked
    }

    let date: Date
    let content: Content
}

struct HomeListProvider: AppIntentTimelineProvider {
    /// iOS gives a widget that is looked at about 40 to 70 drawings a day; opening Talos asks for one at once.
    private static let every: TimeInterval = 30 * 60

    /// Also what a locked phone shows (TalosHomeWidgetBundle), so it never holds a word of a list.
    func placeholder(in _: Context) -> HomeListEntry { HomeListEntry(date: Date(), content: .locked) }

    func snapshot(for configuration: HomeListConfiguration, in context: Context) async -> HomeListEntry {
        // Apple's Add Widget screen: when no widget keeps this size's list any more, the new one starts anew
        if context.isPreview, await Self.isFree(context.family) { await HomeListSync.shared.keep(first: nil, size: "\(context.family)") }
        return await entry(configuration, context)
    }

    func timeline(for configuration: HomeListConfiguration, in context: Context) async -> Timeline<HomeListEntry> {
        Timeline(entries: [await entry(configuration, context)], policy: .after(Date().addingTimeInterval(Self.every)))
    }

    /// No widget of this size without a choice of its own is on the Home Screen. False when iOS does not say.
    private static func isFree(_ family: WidgetFamily) async -> Bool {
        await withCheckedContinuation { done in
            WidgetCenter.shared.getCurrentConfigurations { answer in
                let all = try? answer.get()
                done.resume(returning: all.map { all in
                    !all.contains {
                        $0.kind == HomeListKeys.widgetKind && $0.family == family
                            && $0.widgetConfigurationIntent(of: HomeListConfiguration.self)?.list == nil
                    }
                } ?? false)
            }
        }
    }

    /// A widget added the normal way comes with an empty choice, and iOS does not say which widget asks: all of one size share the list
    /// the first of them showed, and keep it when another list changes or theirs is deleted.
    private func entry(_ configuration: HomeListConfiguration, _ context: Context) async -> HomeListEntry {
        guard !HomeListSync.macs().isEmpty else { return HomeListEntry(date: Date(), content: .closed) }
        await HomeListSync.shared.refresh()
        let silent = await HomeListSync.shared.silent()
        var id = configuration.list?.id
        if id == nil { id = await HomeListSync.shared.first(size: "\(context.family)") }
        if id == nil {
            id = await HomeListQuery().defaultResult()?.id
            if let id, !context.isPreview { await HomeListSync.shared.keep(first: id, size: "\(context.family)") }
        }
        guard let id else { return HomeListEntry(date: Date(), content: silent.isEmpty ? .none : .closed) }
        if silent.contains(where: { id.hasPrefix("\($0)|") }) { return HomeListEntry(date: Date(), content: .closed) }
        for mac in HomeListSync.macs() {
            if let list = await HomeListSync.shared.kept(mac).shown.first(where: { HomeListEntity.id(mac, $0.id) == id }) {
                return HomeListEntry(date: Date(), content: .list(list, keyId: mac.keyId))
            }
        }
        return HomeListEntry(date: Date(), content: .gone)
    }
}

struct HomeListWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: HomeListKeys.widgetKind, intent: HomeListConfiguration.self, provider: HomeListProvider()) { entry in
            HomeListView(content: entry.content)
        }
        .configurationDisplayName("Your list")
        .description("A list or note your agent made for you.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}

// MARK: - The look

/// The app's own cream and ink (apps/web/src/theme/tokens.css). A tinted or clear Home Screen drops them, and nothing here needs colour to be read.
struct HomeListStyle {
    let dark: Bool
    var ground: Color { dark ? Color(red: 0.110, green: 0.094, blue: 0.082) : Color(red: 0.984, green: 0.957, blue: 0.902) }
    var ink: Color { dark ? Color(red: 0.953, green: 0.902, blue: 0.812) : Color(red: 0.082, green: 0.067, blue: 0.059) }
    var quiet: Color { dark ? Color(red: 0.722, green: 0.651, blue: 0.557) : Color(red: 0.353, green: 0.290, blue: 0.235) }
    var hidden: Color { quiet.opacity(0.3) }
    var line: Color { dark ? Color(red: 0.227, green: 0.192, blue: 0.157) : Color(red: 0.827, green: 0.749, blue: 0.612) }
    /// Orange words mean one thing: it needs you.
    var needs: Color { dark ? Color(red: 0.851, green: 0.412, blue: 0.169) : Color(red: 0.604, green: 0.247, blue: 0.071) }
    static func title(_ size: CGFloat) -> Font { .custom("Cinzel", size: size, relativeTo: .headline).weight(.semibold) }
    static func words(_ size: CGFloat) -> Font { .custom("Inter", size: size, relativeTo: .subheadline) }
}

struct HomeListView: View {
    let content: HomeListEntry.Content
    @Environment(\.colorScheme) private var scheme
    @Environment(\.redactionReasons) private var redaction

    var body: some View {
        let style = HomeListStyle(dark: scheme == .dark)
        Group {
            switch content {
            // a locked phone shows that there is a list, and not one word of it, the title included
            case .locked: LockedList(style: style)
            case .list where redaction.contains(.privacy): LockedList(style: style)
            case .list(let list, let keyId): Rows(list: list, keyId: keyId, style: style)
            case .gone: note("This list is gone.", style)
            case .closed: note("Open Talos to see your list.", style)
            case .none: note("Ask your agent for a list. It can stand here.", style)
            }
        }
        .containerBackground(style.ground, for: .widget)
    }

    private func note(_ words: String, _ style: HomeListStyle) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HomeMark()
            Spacer(minLength: 0)
            Text(verbatim: words).font(HomeListStyle.words(14)).foregroundStyle(style.quiet)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }
}

/// Talos's head, the Lock Screen box's own picture.
struct HomeMark: View {
    var body: some View {
        Image("TalosHead").renderingMode(.original).resizable().frame(width: 18, height: 18)
            .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous)).accessibilityHidden(true)
    }
}

private struct LockedList: View {
    let style: HomeListStyle

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(verbatim: "Unlock to see").font(HomeListStyle.words(13)).foregroundStyle(style.quiet)
            ForEach([0.8, 0.55, 0.7], id: \.self) { width in
                HStack(spacing: 8) {
                    Circle().strokeBorder(style.quiet, lineWidth: 1.5).frame(width: 16, height: 16)
                    Capsule().fill(style.hidden).frame(width: 100 * width, height: 7)
                }
            }
        }
        .unredacted()
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("A list. Unlock to see it.")
    }
}

private struct Rows: View {
    let list: HomeList.List
    let keyId: String
    let style: HomeListStyle

    /// More rows than this never fit, whatever the text size.
    private static let most = 8

    /// Every row of every element, with its place, so rows that do not fit are left out one by one.
    private enum Row: Hashable {
        case note(String)
        case item(HomeList.Tick)

        var done: Bool { if case .item(let tick) = self { tick.done } else { false } }
    }

    /// As the agent wrote them, what is done after all the rest.
    private var rows: [Row] {
        let all = list.elements.enumerated().flatMap { place, element -> [Row] in
            switch element {
            case .text(let words): return [.note(words)]
            case .list(let items): return items.enumerated().map { .item(.init(element: place, item: $0.offset, text: $0.element.text, done: $0.element.done)) }
            case .other: return []
            }
        }
        return all.filter { !$0.done } + all.filter(\.done)
    }

    var body: some View {
        let rows = rows
        // the most rows that fit whole, so a widget never shows half a row
        ViewThatFits(in: .vertical) {
            ForEach((0...min(rows.count, Self.most)).reversed(), id: \.self) { top(rows, $0) }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .clipped()
        .privacySensitive()
    }

    private func top(_ rows: [Row], _ count: Int) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(verbatim: list.title).font(HomeListStyle.title(14)).foregroundStyle(style.ink).lineLimit(1).minimumScaleFactor(0.8).padding(.bottom, 5)
            ForEach(Array(rows.prefix(count).enumerated()), id: \.offset) { _, row in
                switch row {
                case .note(let words): Text(verbatim: words).font(HomeListStyle.words(13)).foregroundStyle(style.quiet).lineLimit(2).padding(.vertical, 3)
                case .item(let now):
                    // a Toggle, not a Button: iOS shows its new state at the tap and does not wait for the server
                    Toggle(
                        isOn: now.done,
                        intent: TickHomeListItem(
                            keyId: keyId, list: list.id, tick: .init(element: now.element, item: now.item, text: now.text, done: !now.done))
                    ) { Text(verbatim: now.text) }
                    .toggleStyle(TickStyle(style: style))
                }
            }
            if count < rows.count {
                Text(verbatim: "\(rows.count - count) more").font(HomeListStyle.words(12)).foregroundStyle(style.quiet).padding(.top, 1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct TickStyle: ToggleStyle {
    let style: HomeListStyle

    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 9) {
            Image(systemName: configuration.isOn ? "checkmark.circle" : "circle").font(.system(size: 17)).foregroundStyle(style.quiet).widgetAccentable()
            configuration.label.font(HomeListStyle.words(15)).foregroundStyle(configuration.isOn ? style.quiet : style.ink).lineLimit(1)
            Spacer(minLength: 0)
        }
        .padding(.vertical, 3)
        .contentShape(Rectangle())
    }
}
