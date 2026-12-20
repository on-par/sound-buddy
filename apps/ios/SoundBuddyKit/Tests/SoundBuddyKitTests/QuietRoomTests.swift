import Foundation
import Testing
@testable import SoundBuddyKit

private struct GrantedPermission: MicPermission {
    func request() async -> Bool { true }
}

@MainActor
private final class QuietFakeSource: LiveAudioSource {
    var onReading: (@MainActor (SpectrumReading) -> Void)?
    func start(onReading: @escaping @MainActor (SpectrumReading) -> Void) throws { self.onReading = onReading }
    func stop() { onReading = nil }
}

@MainActor
private final class QuietClock {
    var now = Date(timeIntervalSince1970: 1_000)
}

/// A silent room: every band near the floor, broadband well below speech.
private func silentReading(overallDb: Double = -92) -> SpectrumReading {
    SpectrumReading(
        bands: BandLevels(db: Dictionary(uniqueKeysWithValues: Band.allCases.map { ($0, -95.0) })),
        rtaDb: [-95, -95],
        overallDb: overallDb,
        programFeatures: nil
    )
}

@MainActor
@Suite("Quiet room in AnalyzeModel")
struct QuietRoomAnalyzeTests {
    fileprivate let source = QuietFakeSource()
    fileprivate let clock = QuietClock()
    private static let readingStep: TimeInterval = 0.1

    private func liveModel() async -> AnalyzeModel {
        let model = AnalyzeModel(permission: GrantedPermission(), source: source, now: { [clock] in clock.now })
        await model.appear()
        return model
    }

    private func feed(_ reading: SpectrumReading, seconds: TimeInterval) {
        var elapsed: TimeInterval = 0
        while elapsed < seconds {
            clock.now += Self.readingStep
            elapsed += Self.readingStep
            source.onReading?(reading)
        }
    }

    /// Characterization (2026-11-30, before the hint): a quiet room with flat
    /// hiss around -64 dBFS settled into "Mix is on target". A quiet room is
    /// not an on-target mix, so the quiet hint now takes precedence.
    private static func quietRoomReading() -> SpectrumReading {
        SpectrumReading(
            bands: BandLevels(db: Dictionary(uniqueKeysWithValues: Band.allCases.map { ($0, -68.0) })),
            rtaDb: [-70, -70],
            overallDb: -64,
            programFeatures: nil
        )
    }

    private static func programReading() -> SpectrumReading {
        SpectrumReading(
            bands: BandLevels(db: Dictionary(uniqueKeysWithValues: Band.allCases.map { ($0, -30.0) })),
            rtaDb: [-30, -30],
            overallDb: -22,
            programFeatures: nil
        )
    }

    @Test("a quiet room shows the quiet hint, never the on-target state")
    func quietRoomTakesPrecedenceOverOnTarget() async {
        let model = await liveModel()
        feed(Self.quietRoomReading(), seconds: 30)
        #expect(model.isRoomQuiet)
        #expect(!model.isMixOnTarget)
        #expect(model.coachingPlaceholder == QuietRoomDetector.hint)
    }

    @Test("a silent room (below the meter floor) shows the quiet hint")
    func silentRoom() async {
        let model = await liveModel()
        feed(silentReading(), seconds: 30)
        #expect(model.isRoomQuiet)
        #expect(!model.isMixOnTarget)
        #expect(model.coachingPlaceholder == QuietRoomDetector.hint)
    }

    /// A lopsided quiet room: noise that the coach would otherwise turn
    /// into tips (seen on the simulator's Release build: "Brilliance is
    /// 15.5 dB above the target" from room hiss at about -73 dBFS).
    private static func lopsidedQuietReading() -> SpectrumReading {
        var db = Dictionary(uniqueKeysWithValues: Band.allCases.map { ($0, -80.0) })
        db[Band.allCases.last!] = -62
        db[Band.allCases.first!] = -88
        return SpectrumReading(bands: BandLevels(db: db), rtaDb: [-80, -62], overallDb: -73, programFeatures: nil)
    }

    @Test("a quiet room shows no tips, only the hint")
    func quietRoomHasNoTips() async {
        let model = await liveModel()
        feed(Self.lopsidedQuietReading(), seconds: 30)
        #expect(model.isRoomQuiet)
        #expect(model.coaching.isEmpty)
        #expect(model.problemMarkers.isEmpty)
        #expect(model.coachingPlaceholder == QuietRoomDetector.hint)
    }

    @Test("tips already showing clear once the room goes quiet, and come back with program")
    func tipsClearWhenQuiet() async {
        let model = await liveModel()
        var loud = Dictionary(uniqueKeysWithValues: Band.allCases.map { ($0, -30.0) })
        loud[Band.allCases.first!] = -12
        let lopsidedProgram = SpectrumReading(bands: BandLevels(db: loud), rtaDb: [-30, -12], overallDb: -20, programFeatures: nil)
        feed(lopsidedProgram, seconds: 30)
        #expect(!model.coaching.isEmpty, "precondition: a lopsided mix earns a tip")
        feed(Self.lopsidedQuietReading(), seconds: 30)
        #expect(model.coaching.isEmpty)
        feed(lopsidedProgram, seconds: 30)
        #expect(!model.isRoomQuiet)
        #expect(!model.coaching.isEmpty)
    }

    // MARK: The room goes quiet while the target editor is open (#1853 review)

    /// A mix with one band far above the rest: earns a tip and a marker.
    private static func lopsidedProgramReading() -> SpectrumReading {
        var loud = Dictionary(uniqueKeysWithValues: Band.allCases.map { ($0, -30.0) })
        loud[Band.allCases.first!] = -12
        return SpectrumReading(bands: BandLevels(db: loud), rtaDb: [-30, -12], overallDb: -20, programFeatures: nil)
    }

    /// Long enough for QuietRoomDetector to enter quiet.
    private static let quietSeconds: TimeInterval = 30
    /// A few readings after the edit resolves: the reset must not wait for
    /// the room to come back.
    private static let afterEditSeconds: TimeInterval = 1

    /// Tips showing, the editor opens, and the room goes quiet behind it.
    private func tipsThenQuietWhileEditing() async -> AnalyzeModel {
        let model = await liveModel()
        feed(Self.lopsidedProgramReading(), seconds: 30)
        #expect(!model.coaching.isEmpty, "precondition: a lopsided mix earns a tip")
        #expect(!model.problemMarkers.isEmpty, "precondition: the tip has a marker")
        model.beginTargetEdit()
        feed(Self.lopsidedQuietReading(), seconds: Self.quietSeconds)
        #expect(model.isRoomQuiet, "precondition: the room went quiet during the edit")
        return model
    }

    @Test("tips clear when the edit is cancelled after the room went quiet")
    func quietDuringEditThenCancelClearsTips() async {
        let model = await tipsThenQuietWhileEditing()
        model.cancelTargetEdit()
        feed(Self.lopsidedQuietReading(), seconds: Self.afterEditSeconds)
        #expect(model.isRoomQuiet)
        #expect(model.coaching.isEmpty)
        #expect(model.problemMarkers.isEmpty)
        #expect(model.coachingPlaceholder == QuietRoomDetector.hint)
    }

    @Test("tips clear when an unchanged edit is committed after the room went quiet")
    func quietDuringEditThenUnchangedDoneClearsTips() async {
        let model = await tipsThenQuietWhileEditing()
        let curveBefore = model.coachingCurve
        model.commitTargetEdit()
        #expect(model.coachingCurve == curveBefore, "precondition: Done left the curve unchanged")
        feed(Self.lopsidedQuietReading(), seconds: Self.afterEditSeconds)
        #expect(model.isRoomQuiet)
        #expect(model.coaching.isEmpty)
        #expect(model.problemMarkers.isEmpty)
    }

    @Test("an on-target mix is no longer on target once a quiet-room edit is cancelled")
    func onTargetQuietDuringEditThenCancelIsNotOnTarget() async {
        let model = await liveModel()
        feed(Self.programReading(), seconds: 30)
        #expect(model.isMixOnTarget, "precondition: a flat mix on a flat target is on target")
        model.beginTargetEdit()
        feed(silentReading(), seconds: Self.quietSeconds)
        #expect(model.isRoomQuiet, "precondition: the room went quiet during the edit")
        model.cancelTargetEdit()
        feed(silentReading(), seconds: Self.afterEditSeconds)
        #expect(model.isRoomQuiet)
        #expect(!model.isMixOnTarget)
        #expect(model.coachingPlaceholder == QuietRoomDetector.hint)
    }

    @Test("while the edit is open, a quiet room leaves frozen coaching as it was (#1561)")
    func quietDuringEditKeepsFrozenCoaching() async {
        let model = await liveModel()
        feed(Self.lopsidedProgramReading(), seconds: 30)
        let tips = model.coaching
        let markers = model.problemMarkers
        #expect(!tips.isEmpty, "precondition: a lopsided mix earns a tip")
        model.beginTargetEdit()
        feed(Self.lopsidedQuietReading(), seconds: Self.quietSeconds)
        #expect(model.isRoomQuiet)
        #expect(model.isCoachingFrozen)
        #expect(model.coaching == tips)
        #expect(model.problemMarkers == markers)
    }

    @Test("the hint waits for the dwell")
    func waitsForDwell() async {
        let model = await liveModel()
        feed(silentReading(), seconds: QuietRoomDetector.enterDwellSeconds / 2)
        #expect(!model.isRoomQuiet)
        #expect(model.coachingPlaceholder != QuietRoomDetector.hint)
    }

    @Test("the hint clears when program returns")
    func clearsOnSignal() async {
        let model = await liveModel()
        feed(silentReading(), seconds: 30)
        #expect(model.isRoomQuiet)
        feed(Self.programReading(), seconds: 1)
        #expect(!model.isRoomQuiet)
        #expect(model.coachingPlaceholder != QuietRoomDetector.hint)
    }

    @Test("never shown when not live")
    func notLive() async {
        let model = await liveModel()
        feed(silentReading(), seconds: 30)
        #expect(model.isRoomQuiet)
        model.enterBackground()
        #expect(model.state == .idle)
        #expect(!model.isRoomQuiet)
        #expect(model.coachingPlaceholder != QuietRoomDetector.hint)

        let denied = AnalyzeModel(permission: DeniedPermission(), source: QuietFakeSource(), now: { [clock] in clock.now })
        await denied.appear()
        #expect(denied.state == .micDenied)
        #expect(!denied.isRoomQuiet)
        #expect(denied.coachingPlaceholder != QuietRoomDetector.hint)
    }
}

private struct DeniedPermission: MicPermission {
    func request() async -> Bool { false }
}

@Suite("QuietRoomDetector")
struct QuietRoomDetectorTests {
    private let start = Date(timeIntervalSince1970: 0)
    private static let step: TimeInterval = 0.1

    /// Feeds `level` every step for `seconds`; returns the end time.
    @discardableResult
    private func feed(_ detector: inout QuietRoomDetector, _ level: Double?, from: Date, seconds: TimeInterval) -> Date {
        var time = from
        let end = from.addingTimeInterval(seconds)
        while time < end {
            time = time.addingTimeInterval(Self.step)
            detector.ingest(levelDb: level, at: time)
        }
        return time
    }

    @Test("constants keep a hysteresis band and a positive dwell")
    func constants() {
        #expect(QuietRoomDetector.resumeLevelDb > QuietRoomDetector.quietLevelDb)
        #expect(QuietRoomDetector.enterDwellSeconds > 0)
        #expect(!QuietRoomDetector.hint.isEmpty)
    }

    @Test("enters only after a sustained quiet run")
    func entersAfterDwell() {
        var detector = QuietRoomDetector()
        #expect(!detector.isQuiet)
        let quiet = QuietRoomDetector.quietLevelDb - 5
        let mid = feed(&detector, quiet, from: start, seconds: QuietRoomDetector.enterDwellSeconds - 1)
        #expect(!detector.isQuiet)
        feed(&detector, quiet, from: mid, seconds: 2)
        #expect(detector.isQuiet)
    }

    @Test("no reading level (below the meter floor) counts as quiet")
    func nilIsQuiet() {
        var detector = QuietRoomDetector()
        feed(&detector, nil, from: start, seconds: QuietRoomDetector.enterDwellSeconds + 1)
        #expect(detector.isQuiet)
    }

    @Test("a loud reading during the dwell restarts it")
    func blipRestartsDwell() {
        var detector = QuietRoomDetector()
        let quiet = QuietRoomDetector.quietLevelDb - 5
        var time = feed(&detector, quiet, from: start, seconds: QuietRoomDetector.enterDwellSeconds - 1)
        time = time.addingTimeInterval(Self.step)
        detector.ingest(levelDb: QuietRoomDetector.resumeLevelDb + 10, at: time)
        time = feed(&detector, quiet, from: time, seconds: QuietRoomDetector.enterDwellSeconds - 1)
        #expect(!detector.isQuiet)
        feed(&detector, quiet, from: time, seconds: 2)
        #expect(detector.isQuiet)
    }

    @Test("hysteresis: a level between the two thresholds neither clears nor enters")
    func hysteresis() {
        let between = (QuietRoomDetector.quietLevelDb + QuietRoomDetector.resumeLevelDb) / 2
        var quiet = QuietRoomDetector()
        let time = feed(&quiet, nil, from: start, seconds: QuietRoomDetector.enterDwellSeconds + 1)
        feed(&quiet, between, from: time, seconds: 10)
        #expect(quiet.isQuiet, "a level just above the quiet line must not flicker the hint off")

        var loud = QuietRoomDetector()
        feed(&loud, between, from: start, seconds: QuietRoomDetector.enterDwellSeconds * 3)
        #expect(!loud.isQuiet, "a level above the quiet line never starts the hint")
    }

    @Test("clears as soon as the level rises above the resume line")
    func clears() {
        var detector = QuietRoomDetector()
        var time = feed(&detector, nil, from: start, seconds: QuietRoomDetector.enterDwellSeconds + 1)
        time = time.addingTimeInterval(Self.step)
        detector.ingest(levelDb: QuietRoomDetector.resumeLevelDb + 1, at: time)
        #expect(!detector.isQuiet)
    }

    @Test("reset forgets the run")
    func reset() {
        var detector = QuietRoomDetector()
        let time = feed(&detector, nil, from: start, seconds: QuietRoomDetector.enterDwellSeconds + 1)
        #expect(detector.isQuiet)
        detector.reset()
        #expect(!detector.isQuiet)
        feed(&detector, nil, from: time, seconds: QuietRoomDetector.enterDwellSeconds - 1)
        #expect(!detector.isQuiet)
    }
}
