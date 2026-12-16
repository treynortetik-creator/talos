import CoreGraphics
import Foundation
import Testing

@testable import TalosDesktopCore
import TalosTestSupport

/// The batch-1 acts (two sheets) and December's tree beat: the model's lengths are the manifests' own, the sheets are checked at enable
/// and given back when their clip is over (the sprite drops them), and the seasonal beats join the idle pool only for art that has them, at their
/// own weight and never twice inside their cool-down.
@MainActor
@Suite("Companion acts and December's tree")
struct CompanionActsAndTreeTests {
  static let plainDir = URL(fileURLWithPath: companionResourcesDir, isDirectory: true)
  static let xmasDir = plainDir.appendingPathComponent("christmas", isDirectory: true)
  static let acts = ["doze", "tinker-gear", "read-scroll", "water-plant", "cheer", "facepalm", "peek"]

  func manifest(_ dir: URL) throws -> CompanionAtlas {
    try CompanionAtlas.decode(try #require(FileManager.default.contents(atPath: dir.path + "/companion.json"))).get()
  }

  func pool(_ a: CompanionAtlas) -> [String: TimeInterval] {
    a.antics(among: Array(CompanionModel.idleAntics.keys) + Array(CompanionModel.seasonalAntics.keys))
  }

  // MARK: the manifests

  @Test(arguments: [false, true])
  func theActsAreOnTheirTwoSheetsAndTheirLengthsAreTheManifests(christmas: Bool) throws {
    let a = try manifest(christmas ? Self.xmasDir : Self.plainDir)
    #expect(a.grid(.talosActsA) == .init(columns: 32, rows: 3) && a.grid(.talosActsB) == .init(columns: 24, rows: 4))
    for name in Self.acts {
      let clip = try #require(a.clip(name), "\(name)")
      #expect(clip.sheet == (["doze", "tinker-gear", "read-scroll"].contains(name) ? CompanionAtlas.Sheet.talosActsA : CompanionAtlas.Sheet.talosActsB), "\(name)")
      #expect(abs(Double(clip.totalMs) / 1000 - (CompanionModel.idleAntics[name] ?? -1)) < 0.001, "\(name): the model's length is the manifest's sum")
      #expect(CompanionModel.shippedAntics[name] == CompanionModel.idleAntics[name])
      #expect(clip.frames.allSatisfy { $0.ms >= CompanionAtlas.minLimitMs }, "\(name)")
    }
  }

  @Test func theTwoHalvesOfTheDozeAreTheFallAsleepAndWakeUpClipsAndNothingPlaysThem() throws {
    let a = try manifest(Self.plainDir)
    let doze = try #require(a.clip("doze")), down = try #require(a.clip("fall-asleep")), up = try #require(a.clip("wake-up"))
    #expect(down.sheet == .talosActsA && up.sheet == .talosActsA && down.row == doze.row && up.row == doze.row)
    for name in ["fall-asleep", "wake-up"] {
      #expect(CompanionAtlas.knownClips.contains(name))
      #expect(CompanionModel.shippedAntics[name] == nil && CompanionModel.idleAntics[name] == nil && !CompanionModel.isAntic(name), "\(name) is not an antic: the nap keeps sleep, wake and sleep-loop")
    }
  }

  @Test func theChristmasBeatsLengthsAreTheManifestsAndOnlyChristmasHasThem() throws {
    let x = try manifest(Self.xmasDir), p = try manifest(Self.plainDir)
    #expect(x.grid(.talosTree) == .init(columns: 60, rows: 2))
    #expect(CompanionModel.seasonalAntics["xmas-tree"] == CompanionModel.SeasonalAntic(seconds: 5.93, weight: 0.4, cooldown: 150))
    #expect(CompanionModel.seasonalAntics["xmas-eyes"] == CompanionModel.SeasonalAntic(seconds: 1.39, weight: 0.5, cooldown: 90))
    for (name, beat) in CompanionModel.seasonalAntics {
      let clip = try #require(x.clip(name), "\(name)")
      #expect(clip.sheet == CompanionAtlas.Sheet.talosTree && !clip.loop)
      #expect(abs(Double(clip.totalMs) / 1000 - beat.seconds) < 0.001, "\(name): the model's length is the manifest's sum")
      #expect(clip.frames.allSatisfy { $0.ms >= CompanionAtlas.minLimitMs }, "\(name)")
      #expect(p.clip(name) == nil, "\(name) is not in the plain manifest")
      #expect(CompanionModel.isAntic(name), "the view cuts \(name) like any antic")
    }
    #expect(Set(pool(p).keys).isDisjoint(with: CompanionModel.seasonalAntics.keys))
    #expect(Set(pool(x).keys).isSuperset(of: CompanionModel.seasonalAntics.keys))
  }

  // MARK: the pictures

  @Test(arguments: [1, 2])
  func everyFrameOfEveryActAndTheTreeBeatIsADrawnCell(scale: Int) throws {
    for dir in [Self.plainDir, Self.xmasDir] {
      let loaded = try LoadedAtlas.load(directory: dir, scale: scale, mini: false).get()
      let a = loaded.manifest
      for name in Self.acts + (dir == Self.xmasDir ? Array(CompanionModel.seasonalAntics.keys) : []) {
        let clip = try #require(a.clip(name))
        let img = try #require(loaded.image(clip.sheet))
        let g = a.grid(clip.sheet)
        let cw = img.width / g.columns, ch = img.height / g.rows
        for f in clip.frames {
          let cell = try #require(img.cropping(to: CGRect(x: f.col * cw, y: clip.row * ch, width: cw, height: ch)))
          // A peek starts almost out of sight, so the bar is only "not a blank cell".
          #expect(opaquePixels(cell) > cw * ch / 400, "\(dir.lastPathComponent) \(name) col \(f.col) at \(scale)x is blank")
        }
      }
    }
  }

  func opaquePixels(_ img: CGImage) -> Int {
    let w = img.width, h = img.height
    var px = [UInt8](repeating: 0, count: w * h * 4)
    let ctx = CGContext(data: &px, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
    var n = 0
    for i in stride(from: 3, to: px.count, by: 4) where px[i] > 200 { n += 1 }
    return n
  }

  // MARK: loading: validated at enable, dropped when their clip is over

  @Test(arguments: [1, 2])
  func theActsAndTreeSheetsAreCheckedAtEnableButNotKept(scale: Int) throws {
    for dir in [Self.plainDir, Self.xmasDir] {
      let a = try LoadedAtlas.load(directory: dir, scale: scale, mini: false).get()
      #expect(a.loadedSheetCount == 3, "only the base sheets and the idle loops stay decoded: \(a.loadedSheetCount)")
      #expect(a.image(.talosActsA) != nil && a.image(.talosActsB) != nil)
      #expect(a.loadedSheetCount == 5, "an act's sheet is decoded when its clip plays")
      if dir == Self.xmasDir {
        #expect(a.image(.talosTree) != nil)
        #expect(a.loadedSheetCount == 6)
      }
    }
  }

  @Test func onlyTheActsAndTreeSheetsAreTransient() {
    let t = Set(CompanionAtlas.Sheet.allCases.filter(\.isTransient))
    #expect(t == [.talosActsA, .talosActsB, .talosTree])
  }

  @Test func whatToDropWhenTheClipOnScreenChanges() {
    #expect(CompanionAtlas.Sheet.transientToDrop(previous: .talosActsA, next: .talosLife) == .talosActsA)
    #expect(CompanionAtlas.Sheet.transientToDrop(previous: .talosTree, next: nil) == .talosTree)
    #expect(CompanionAtlas.Sheet.transientToDrop(previous: .talosActsA, next: .talosActsB) == .talosActsA)
    #expect(CompanionAtlas.Sheet.transientToDrop(previous: .talosActsA, next: .talosActsA) == nil, "the same sheet stays")
    #expect(CompanionAtlas.Sheet.transientToDrop(previous: .talosLife, next: .talosActsA) == nil, "talos-life is not transient")
    #expect(CompanionAtlas.Sheet.transientToDrop(previous: nil, next: .talosActsA) == nil)
  }

  @Test(arguments: [1, 2])
  func theDecodedCountGoesUpWhilstAnActPlaysAndBackDownWhenAnotherSheetStarts(scale: Int) throws {
    let a = try LoadedAtlas.load(directory: Self.xmasDir, scale: scale, mini: false).get()
    let base = a.loadedSheetCount
    // What the sprite does for a clip: draw from its sheet, then give back the transient one that was on screen before.
    var onScreen: CompanionAtlas.Sheet?
    func play(_ name: String) throws {
      let sheet = try #require(a.manifest.clip(name)).sheet
      #expect(a.image(sheet) != nil)
      if let d = CompanionAtlas.Sheet.transientToDrop(previous: onScreen, next: sheet) { a.drop(d) }
      onScreen = sheet
    }
    try play("doze")
    #expect(a.loadedSheetCount == base + 1, "the act's sheet is decoded while it plays")
    try play("tinker-gear")
    #expect(a.loadedSheetCount == base + 1, "a second clip on the same sheet decodes nothing more")
    try play("peek")
    #expect(a.loadedSheetCount == base + 1, "the second acts sheet replaces the first")
    try play("xmas-tree")
    #expect(a.loadedSheetCount == base + 1)
    try play("sit")
    #expect(a.loadedSheetCount == base + 1, "the tree sheet is back down; sit's talos-life stays (out of scope)")
    a.drop(.talosLife)
    #expect(a.loadedSheetCount == base, "back to the base sheets and the idle loops")
    #expect(a.image(.talosActsA) != nil, "a dropped sheet decodes again when its clip plays again")
    #expect(a.firstFailure == nil)
  }

  @Test func theMiniDecodesNoneOfThem() throws {
    let a = try LoadedAtlas.load(directory: Self.xmasDir, scale: 2, mini: true).get()
    #expect(a.loadedSheetCount == 2)
  }

  @Test(arguments: ["talos-acts-a-2x.png", "talos-acts-b-2x.png", "talos-tree-2x.png"])
  func aMissingOrCutSheetIsNamedAtEnable(file: String) throws {
    let tmp = URL(fileURLWithPath: TestTemp.base + "companion-acts-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.copyItem(at: Self.xmasDir, to: tmp)
    defer { try? FileManager.default.removeItem(at: tmp) }
    let url = tmp.appendingPathComponent(file)
    let whole = try Data(contentsOf: url)
    try whole.prefix(whole.count / 2).write(to: url)
    switch LoadedAtlas.load(directory: tmp, scale: 2, mini: false) {
    case .success: Issue.record("\(file) cut short must fail at enable")
    case .failure(let e): #expect(e.file == file, "\(e)")
    }
    try FileManager.default.removeItem(at: url)
    #expect(LoadedAtlas.load(directory: tmp, scale: 2, mini: false).failureValue == .missing(file: file))
  }

  @Test func aBrokenChristmasSetFallsBackToThePlainCharacter() throws {
    let tmp = URL(fileURLWithPath: TestTemp.base + "companion-xmas-broken-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.copyItem(at: Self.xmasDir, to: tmp)
    defer { try? FileManager.default.removeItem(at: tmp) }
    try FileManager.default.removeItem(at: tmp.appendingPathComponent("talos-tree-2x.png"))
    let r = LoadedAtlas.load(preferring: tmp, fallback: Self.plainDir, scale: 2, mini: false)
    #expect(r.directory == Self.plainDir)
    #expect((try r.result.get()).manifest.clip("xmas-tree") == nil)
  }

  // MARK: the idle pool

  func dice() -> (ClosedRange<Double>) -> Double {
    var x: UInt64 = 0x9E37_79B9_7F4A_7C15
    return { range in
      x = x &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
      return range.lowerBound + (range.upperBound - range.lowerBound) * Double(x >> 11) / Double(1 << 53)
    }
  }

  /// Runs an idle character for `seconds` of fake time (the owner pokes every 400 s so Asleep never comes) and returns when each antic started.
  func starts(pool: [String: TimeInterval], seconds: Double, random: @escaping (ClosedRange<Double>) -> Double) -> [(at: Double, clip: String)] {
    var r = Rig(random: random)
    r.env.secondsSinceInput = 1
    r.env.antics = pool
    var out: [(Double, String)] = []
    var seen = -1
    var t = 0.0
    var o = r.tick()
    while t < seconds {
      o = r.tick(1)
      t += 1
      if let a = o.animation, a.seq != seen, CompanionModel.isAntic(a.clip) {
        seen = a.seq
        out.append((t, a.clip))
      }
      if Int(t) % 400 == 0 { _ = r.model.activity(mono: r.mono, wall: r.wall) }
    }
    return out
  }

  @Test func theNormalArtNeverPicksTheSeasonalBeats() throws {
    let p = pool(try manifest(Self.plainDir))
    let s = starts(pool: p, seconds: 6000, random: dice())
    #expect(s.count > 100)
    #expect(s.allSatisfy { CompanionModel.seasonalAntics[$0.clip] == nil })
  }

  @Test func christmasArtPicksTheTreeAndTheEyesSometimesButNeverInsideTheCooldown() throws {
    let p = pool(try manifest(Self.xmasDir))
    let s = starts(pool: p, seconds: 12000, random: dice())
    for (name, beat) in CompanionModel.seasonalAntics {
      let at = s.filter { $0.clip == name }.map(\.at)
      #expect(at.count >= 3, "\(name) comes up now and then: \(at.count)")
      for (a, b) in zip(at, at.dropFirst()) { #expect(b - a >= beat.cooldown, "\(name) twice \(b - a) s apart") }
      let share = Double(at.count) / Double(s.count)
      #expect(share < 0.1, "\(name) is rarer than a normal antic: \(share)")
    }
    #expect(Set(s.map(\.clip)).isSuperset(of: Self.acts), "the acts are in the pool too")
  }

  @Test func aBeatAloneInThePoolWaitsOutItsCooldown() {
    let s = starts(pool: ["xmas-tree": 5.93], seconds: 400, random: { $0.lowerBound })
    #expect(s.count >= 2 && s.count <= 3, "\(s)")
    for (a, b) in zip(s, s.dropFirst()) { #expect(b.at - a.at >= 150) }
  }

  @Test func theSeasonalCooldownSurvivesAModelRebuild() {
    let dice: (ClosedRange<Double>) -> Double = { $0.lowerBound }
    var r = Rig(random: dice)
    r.env.secondsSinceInput = 1
    r.env.antics = ["xmas-tree": 5.93]
    var played = 0.0
    var t = 0.0
    while played == 0, t < 100 {
      r.tick(1)
      t += 1
      if r.last?.animation?.clip == "xmas-tree" { played = t }
    }
    #expect(played > 0, "the tree plays once, alone in the pool")
    // A size change, the end of a snooze or off and on builds a new model from the carry.
    r.model = CompanionModel(random: dice, carry: r.model.carry)
    r.env.secondsSinceInput = 1
    var again: [Double] = []
    var seen = -1
    while t < played + 140 {
      let o = r.tick(1)
      t += 1
      if let a = o.animation, a.seq != seen, a.clip == "xmas-tree" { seen = a.seq; again.append(t - played) }
    }
    #expect(again.isEmpty, "the tree came again \(again) s after it played, inside its 150 s cool-down")
  }

  @Test func theWeightIsItsShareOfANormalAnticsChance() {
    // One normal antic (weight 1) against the tree (0.4): the dice at 0.6 of the range fall past the normal's share on the first roll.
    var normalFirst = Rig(random: { $0.lowerBound + ($0.upperBound - $0.lowerBound) * ($0 == CompanionModel.anticGap ? 0 : 0.5) })
    normalFirst.env.secondsSinceInput = 1
    normalFirst.env.antics = ["sit": 7.02, "xmas-tree": 5.93]
    normalFirst.advance(30, step: 1)
    #expect(normalFirst.anims.contains("sit"))
    var treeFirst = Rig(random: { $0.lowerBound + ($0.upperBound - $0.lowerBound) * ($0 == CompanionModel.anticGap ? 0 : 0.95) })
    treeFirst.env.secondsSinceInput = 1
    treeFirst.env.antics = ["sit": 7.02, "xmas-tree": 5.93]
    treeFirst.advance(30, step: 1)
    #expect(treeFirst.anims.first { CompanionModel.isAntic($0) } == "xmas-tree", "a roll in the last 0.4/1.4 of the range is the tree: \(treeFirst.anims)")
  }
}

extension Result {
  fileprivate var failureValue: Failure? {
    if case .failure(let e) = self { return e }
    return nil
  }
}
