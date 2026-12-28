import SoundBuddyKit
import SwiftUI
import UIKit

@main
struct SoundBuddyApp: App {
    @State private var model: AnalyzeModel
    @State private var micInputs: MicInputController
    @State private var keepAwake = KeepAwakeController(timer: UIApplication.shared)

    init() {
        // #1772: Absolute became the default; reset build 14's stored
        // Relative once, before any @AppStorage reads it.
        RTAViewMode.migrateToAbsoluteDefault(in: .standard)
        // One controller shared by capture (applies the choice) and Settings
        // (lists and changes it).
        let inputs = MicInputController(session: SystemMicInputSession())
        _micInputs = State(initialValue: inputs)
        var target = IdealCurveLibrary.liveDefault()
        var targetIsAuto = true
        // Demo sources replace the mic entirely: MicCapture (and its
        // AVAudioEngine) is only built when no demo is requested, so a demo
        // launch never touches the microphone or raises the record prompt.
        var demoSource: LiveAudioSource?
        #if DEBUG
        if CoachingDemoSource.isRequested(by: ProcessInfo.processInfo.arguments) {
            demoSource = CoachingDemoSource(target: target)
        }
        if SpeechBedDemoSource.isRequested(by: ProcessInfo.processInfo.arguments) {
            demoSource = SpeechBedDemoSource()
        }
        // #1740: real noise through the real analyzer, against the target it
        // should track once #1726's bandwidth correction is drawn. The test
        // target is pinned (not auto) so the program classifier can't swap it.
        if let color = TestNoiseDemo.color(from: ProcessInfo.processInfo.arguments) {
            demoSource = TestNoiseSource(color: color)
            target = TestNoiseDemo.target(for: color)
            targetIsAuto = false
        }
        #endif
        var permission: MicPermission = SystemMicPermission()
        #if DEBUG
        // Simulator proofs: demo sources (and -skipMicPrompt) never show the
        // record-permission alert over the screen being captured.
        if DebugLaunchOptions.skipsMicPermissionPrompt(ProcessInfo.processInfo.arguments) {
            permission = PreGrantedMicPermission()
        }
        #endif
        let source: LiveAudioSource = demoSource ?? MicCapture(inputs: inputs)
        let analyze = AnalyzeModel(
            permission: permission,
            source: source,
            target: target,
            targetIsAuto: targetIsAuto
        )
        #if DEBUG
        TargetEditDemo.apply(ProcessInfo.processInfo.arguments, to: analyze)
        #endif
        _model = State(initialValue: analyze)
    }

    var body: some Scene {
        WindowGroup {
            RootTabView(
                model: model,
                keepAwake: keepAwake,
                micInputs: micInputs
            )
        }
    }
}

#if DEBUG
/// `-targetEditDemo [presetId]`: opens Analyze already in target-edit mode
/// and, when a preset id follows (for example `worship-room`), selects that
/// pill, so simulator proof of the preset row needs no taps (#1725).
/// Compiles out of Release, like `-coachingDemo`.
private enum TargetEditDemo {
    @MainActor
    static func apply(_ arguments: [String], to model: AnalyzeModel) {
        guard let flagIndex = arguments.firstIndex(of: "-targetEditDemo") else { return }
        model.beginTargetEdit()
        guard flagIndex + 1 < arguments.count,
              let preset = TargetCurvePreset.all.first(where: { $0.id == arguments[flagIndex + 1] })
        else { return }
        model.selectTargetPreset(preset)
    }
}

/// `-coachingDemo`: replaces the mic with a synthetic, fluctuating reading
/// stream so the coaching stack can be recorded on a simulator with no audio
/// input (#1700, #1715). It loops a 60 s script:
///
/// - 0-30 s, a problem mix: Bass runs hot and Presence low, and the two trade
///   which is worse every ~1.5 s (raw deltas swing across the 4 dB enter
///   threshold), so tips appear only after the dwell, hold well past 8 s,
///   and never reorder. Low-mid spikes for 1.5 s every 7 s, too briefly to
///   earn a tip.
/// - 30-60 s, the mix is fixed: every band sits near the target with a
///   little jitter, the tips clear after the exit dwell, and the calm
///   'Mix is on target' state shows.
///
/// Compiles out of Release.
@MainActor
private final class CoachingDemoSource: LiveAudioSource {
    static func isRequested(by arguments: [String]) -> Bool {
        arguments.contains("-coachingDemo")
    }

    static let loopSeconds = 60.0
    static let problemSeconds = 30.0
    private static let readingsPerSecond = 20.0
    private static let baseDb = -30.0
    private let targets: [Band: Double]
    private let rtaBands: [Band]
    private var task: Task<Void, Never>?

    init(target: IdealCurve) {
        targets = target.bandTargets
        rtaBands = RTALayout.standard.bands.map { Band.containing(hz: $0.centerHz) ?? .brilliance }
    }

    func start(onReading: @escaping @MainActor (SpectrumReading) -> Void) throws {
        stop()
        let interval = Duration.seconds(1 / Self.readingsPerSecond)
        let started = Date()
        task = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: interval)
                guard let self else { return }
                onReading(self.reading(at: Date().timeIntervalSince(started)))
            }
        }
    }

    func stop() {
        task?.cancel()
        task = nil
    }

    /// Offsets from the target (dB) at `t` seconds into the demo.
    private func offsets(at t: Double) -> [Band: Double] {
        let phase = t.truncatingRemainder(dividingBy: Self.loopSeconds)
        guard phase < Self.problemSeconds else {
            return [.mid: 0.8 * sin(t * 2.3), .bass: 0.6 * sin(t * 1.7)]
        }
        let swap = sin(t * .pi / 1.5) // flips sign every 1.5 s
        var result: [Band: Double] = [
            .bass: 7 + 4 * swap,
            .presence: -(7 - 4 * swap),
        ]
        if phase.truncatingRemainder(dividingBy: 7) > 5.5 {
            result[.lowMid] = 9
        }
        return result
    }

    private func reading(at t: Double) -> SpectrumReading {
        let offsets = offsets(at: t)
        var db: [Band: Double] = [:]
        for band in Band.allCases {
            let jitter = 0.4 * sin(t * 7.3 + Double(Band.allCases.firstIndex(of: band) ?? 0))
            db[band] = Self.baseDb + (targets[band] ?? 0) + (offsets[band] ?? 0) + jitter
        }
        let rta = rtaBands.enumerated().map { index, band in
            (db[band] ?? Self.baseDb) - 6 + 1.5 * sin(t * 11 + Double(index) * 0.7)
        }
        return SpectrumReading(bands: BandLevels(db: db), rtaDb: rta, overallDb: -18)
    }
}
#endif

#if DEBUG
/// `-speechBedDemo`: replaces the mic with a synthetic speech-over-underscore
/// reading stream (#1702) so the Speech + bed state can be recorded on a
/// simulator with no audio input. A voice talks at ~4 syllables per second
/// with a phrase pause every 3.2 s over a quiet pad. Each reading carries
/// ProgramFeatures shaped like the real analyzer's for that moment (voice
/// band heavy on the words, the pad's low end in the gaps), and the real
/// classifier and tracker decide the state. Against the speech curve the
/// pad's sub-bass, bass and air read +10 to +14 dB hot and the voice is a
/// little thin in the mids, so in Speech + bed only the Mid tip shows.
///
/// Compiles out of Release, like `-coachingDemo`.
@MainActor
private final class SpeechBedDemoSource: LiveAudioSource {
    static func isRequested(by arguments: [String]) -> Bool {
        arguments.contains("-speechBedDemo")
    }

    private static let readingsPerSecond = 20.0
    private static let baseDb = -40.0
    private static let offsets: [Band: Double] = [.subBass: 14, .bass: 12, .brilliance: 10, .mid: -7]
    private let targets: [Band: Double]
    private let rtaBands: [Band]
    private var task: Task<Void, Never>?

    init() {
        let speech = try? IdealCurveLibrary.builtIn(id: IdealCurveLibrary.speechPodcastId)
        targets = speech?.bandTargets ?? [:]
        rtaBands = RTALayout.standard.bands.map { Band.containing(hz: $0.centerHz) ?? .brilliance }
    }

    func start(onReading: @escaping @MainActor (SpectrumReading) -> Void) throws {
        stop()
        let interval = Duration.seconds(1 / Self.readingsPerSecond)
        let started = Date()
        task = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: interval)
                guard let self else { return }
                onReading(self.reading(at: Date().timeIntervalSince(started)))
            }
        }
    }

    func stop() {
        task?.cancel()
        task = nil
    }

    /// Syllable envelope in dB (0 = peak), nil between words and phrases.
    private static func voiceDb(at t: Double) -> Double? {
        if t.truncatingRemainder(dividingBy: 3.2) > 2.6 { return nil }
        if t.truncatingRemainder(dividingBy: 0.25) > 0.17 { return nil }
        return -6 * (0.5 + 0.5 * sin(t * 5.3))
    }

    private func reading(at t: Double) -> SpectrumReading {
        let voice = Self.voiceDb(at: t)
        let features = voice.map { envelope in
            ProgramFeatures(
                speechBandFraction: 0.9, subFraction: 0.025, airFraction: 0.002,
                centroidHz: 3_000, flatness: 0.001, levelDb: -29 + envelope
            )
        } ?? ProgramFeatures(
            speechBandFraction: 0.1, subFraction: 0.6, airFraction: 0.05,
            centroidHz: 700, flatness: 0.001, levelDb: -50 + 1.5 * sin(t * 0.4)
        )
        var db: [Band: Double] = [:]
        for band in Band.allCases {
            let jitter = 0.4 * sin(t * 7.3 + Double(Band.allCases.firstIndex(of: band) ?? 0))
            db[band] = Self.baseDb + (targets[band] ?? 0) + (Self.offsets[band] ?? 0) + jitter
        }
        let rta = rtaBands.enumerated().map { index, band in
            (db[band] ?? Self.baseDb) - 6 + 1.5 * sin(t * 11 + Double(index) * 0.7)
        }
        return SpectrumReading(bands: BandLevels(db: db), rtaDb: rta, overallDb: features.levelDb, programFeatures: features)
    }
}
#endif

#if DEBUG
/// `-testNoise [pink|white]` (#1740): seeded pink or white noise at about
/// -20 dBFS, generated in-process and run through the real SpectrumAnalyzer
/// (the same 1/6-octave band sums the mic path uses), so the RTA shows what
/// real noise looks like with #1726's bandwidth correction. Pink pairs with a
/// -3 dB/oct target and white with flat; both should read level with the
/// line. Never touches the mic. Compiles out of Release.
@MainActor
private final class TestNoiseSource: LiveAudioSource {
    private static let sampleRate = 48_000.0
    private static let readingsPerSecond = 20.0
    private var generator: TestNoiseGenerator
    private var analyzer: SpectrumAnalyzer?
    private var task: Task<Void, Never>?

    init(color: TestNoiseColor) {
        generator = TestNoiseGenerator(color: color, seed: 1740)
    }

    func start(onReading: @escaping @MainActor (SpectrumReading) -> Void) throws {
        stop()
        analyzer = try SpectrumAnalyzer(sampleRate: Self.sampleRate)
        let interval = Duration.seconds(1 / Self.readingsPerSecond)
        task = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: interval)
                guard let self else { return }
                if let reading = self.nextReading() { onReading(reading) }
            }
        }
    }

    private func nextReading() -> SpectrumReading? {
        guard let analyzer else { return nil }
        return try? analyzer.analyze(generator.next(count: analyzer.fftSize))
    }

    func stop() {
        task?.cancel()
        task = nil
    }
}
#endif
