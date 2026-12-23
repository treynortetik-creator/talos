import Foundation

/// Makes a value the first time it is asked for, and hands out that same one after. The Mac app keeps its supervisor controller
/// in one of these instead of a `@StateObject`: a `@StateObject` also makes the App scene rebuild whenever the controller
/// publishes (once a second), and every rebuild of the scene swaps the menu at the top of the screen.
@MainActor
public final class LazyOnce<Value> {
  private let make: @MainActor () -> Value
  private var made: Value?
  public private(set) var makeCount = 0

  public init(_ make: @escaping @MainActor () -> Value) { self.make = make }

  public var value: Value {
    if let made { return made }
    let v = make()
    makeCount += 1
    made = v
    return v
  }

  public var isMade: Bool { made != nil }
}
