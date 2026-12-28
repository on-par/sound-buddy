import Foundation

/// One suggested EQ move for a coaching tip: a bell at `freqHz` with width
/// `q`, moved by `gainDb`. Smart Mixing shows it; the engineer makes the move
/// on their own mixer.
public struct EQMoveSuggestion: Equatable, Sendable {
    public let freqHz: Double
    public let q: Double
    public let gainDb: Double

    public init(freqHz: Double, q: Double, gainDb: Double) {
        self.freqHz = freqHz
        self.q = q
        self.gainDb = gainDb
    }
}

/// Turns a band-deviation `CoachingEvent` into an `EQMoveSuggestion`: centred
/// in the coached band, as wide as the band, gain opposite the deviation and
/// never more than ±`maxGainDb`. Every value is snapped to `EQStepGrid`. Pure.
public enum EQMoveSuggester {
    /// A suggestion never asks for more than this much cut or boost.
    public static let maxGainDb = 3.0
    public static let minQ = 0.3
    public static let maxQ = 10.0

    /// `nil` when `event` is not a band-deviation tip with a band and a
    /// finite, non-zero deviation.
    public static func suggestion(for event: CoachingEvent) -> EQMoveSuggestion? {
        guard event.ruleType == .bandDeviation, let band = event.band,
              let deviation = SmartMixingFormat.deviationDb(of: event)
        else { return nil }
        let centre = centreHz(for: band)
        return EQMoveSuggestion(
            freqHz: EQStepGrid.snappedFreqHz(centre),
            q: EQStepGrid.snappedQ(clampQ(centre / (band.highHz - band.lowHz))),
            gainDb: EQStepGrid.snappedGainDb(clampGain(-deviation))
        )
    }

    /// Geometric centre of the coached band's [lowHz, highHz) range.
    private static func centreHz(for band: Band) -> Double {
        (band.lowHz * band.highHz).squareRoot()
    }

    private static func clampGain(_ db: Double) -> Double {
        min(maxGainDb, max(-maxGainDb, db))
    }

    private static func clampQ(_ q: Double) -> Double {
        min(maxQ, max(minQ, q))
    }
}
