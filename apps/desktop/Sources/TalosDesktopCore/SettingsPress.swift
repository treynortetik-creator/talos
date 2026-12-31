import Foundation

/// A person's own press on a marked row or Copy file button. A Run spends `HumanActivation` separately.
///
/// Two proofs have to meet, and the page can make neither:
/// 1. `reached`: the window's own `sendEvent` saw a person's mouse release, or Return or Space, aimed at the page while the window was key;
/// 2. `pressed`: the app's script in the page (`ProtectedInputScript`, a world page code cannot reach) saw that press begin and end on the
///    same marked element.
/// One event makes at most one press, spent by the first request.
///
/// The limit: the page chooses what it marks. A server that was taken over can put a mark under something else the person presses.
public struct SettingsPress: Sendable {
  private var event: Double?
  private enum Target: Equatable, Sendable { case row(String), copy(String, String), terminal(Int) }
  private var press: (target: Target, at: Double)?

  public init() {}

  /// A new press starts, whoever made it: what came before it is over.
  public mutating func began() {
    event = nil
    press = nil
  }

  /// The native button receives both ends of a press directly, without a page message.
  public mutating func terminalDown(_ tab: Int, at now: Double) {
    began()
    press = (.terminal(tab), now)
  }
  public mutating func takeTerminal(_ tab: Int, now: Double) -> Bool { take(target: .terminal(tab), now: now) }

  /// A person's release or key was delivered to the page.
  public mutating func reached(at now: Double) { event = now }

  /// The person let the key of that press go. Space presses a button only now, so its time counts from here, as a click's does. It makes no press
  /// by itself: without one that began and is still unused, this is nothing.
  public mutating func released(at now: Double) { if event != nil { event = now } }

  /// The script saw it land on the row of `key`. Without an event of a person that nothing has used yet, this is nothing.
  public mutating func pressed(_ key: MacSettingKey) { pressed(target: .row(key.rawValue)) }
  /// The same for a button of the page that opens one of the app's own rows.
  public mutating func pressed(_ row: MacSettingsNativeRow) { pressed(target: .row(row.rawValue)) }
  /// The isolated script's press is the entire request. The page itself supplies no command or address.
  public mutating func takeScheduleControl(now: Double) -> Bool {
    pressed(target: .row("schedule_control"))
    return take(target: .row("schedule_control"), now: now)
  }
  /// The reply identifies this request even for a text preview, which has no media id.
  public mutating func pressed(copy id: String) -> String? {
    let request = UUID().uuidString
    pressed(target: .copy(id, request))
    return press == nil ? nil : request
  }
  private mutating func pressed(target: Target) {
    press = event.map { (target, $0) }
    event = nil
  }

  /// Spends the press: true when it was on the row of `key` and no more than `seconds` ago.
  public mutating func take(_ key: MacSettingKey, now: Double, within seconds: Double = PaneRun.clickSeconds) -> Bool {
    take(target: .row(key.rawValue), now: now, within: seconds)
  }
  public mutating func take(_ row: MacSettingsNativeRow, now: Double) -> Bool { take(target: .row(row.rawValue), now: now) }
  public mutating func take(copy id: String, request: String, now: Double) -> Bool {
    take(target: .copy(id, request), now: now)
  }
  private mutating func take(target: Target, now: Double, within seconds: Double = PaneRun.clickSeconds) -> Bool {
    defer { press = nil }
    guard let press, press.target == target, now >= press.at else { return false }
    return now - press.at <= seconds
  }
}
