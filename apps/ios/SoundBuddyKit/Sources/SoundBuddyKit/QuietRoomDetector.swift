import Foundation

/// Decides when a live room is too quiet to analyze, so Analyze and Mix can
/// say so instead of a calm "Mix is on target" (App Review often runs in a
/// silent room). Pure and time-injected: `AnalyzeModel` feeds it every
/// reading's broadband level.
public struct QuietRoomDetector: Equatable, Sendable {
    /// Below this broadband dBFS a reading counts as quiet. With the phone
    /// mic offset (`AnalyzeModel.phoneMicSplOffsetDb`, 103 dB) it is about
    /// 43 dB SPL: room tone and HVAC, well under speech at a few feet (about
    /// -40 dBFS, `ProgramContentClassifier.quietLevelDb`) and above the
    /// classifier's hard silence line (`silenceLevelDb`, -70), so steady room
    /// hiss that the coach would call "on target" still counts as quiet.
    public static let quietLevelDb = -60.0
    /// Hysteresis: once quiet, the hint stays until the level rises above
    /// this, so a level hovering around `quietLevelDb` does not flicker it.
    public static let resumeLevelDb = -54.0
    /// How long the room must stay quiet before the hint shows, so a pause
    /// between songs or sentences does not raise it.
    public static let enterDwellSeconds = 4.0
    public static let hint = "It's quiet. Play music or speak near the device."

    public private(set) var isQuiet = false
    private var quietSince: Date?

    public init() {}

    /// `levelDb` nil means the reading was at or below the meter floor.
    public mutating func ingest(levelDb: Double?, at time: Date) {
        let level = levelDb ?? -Double.infinity
        if isQuiet {
            if level > Self.resumeLevelDb {
                isQuiet = false
                quietSince = nil
            }
            return
        }
        guard level < Self.quietLevelDb else {
            quietSince = nil
            return
        }
        let since = quietSince ?? time
        quietSince = since
        if time.timeIntervalSince(since) >= Self.enterDwellSeconds {
            isQuiet = true
        }
    }

    public mutating func reset() {
        isQuiet = false
        quietSince = nil
    }
}
