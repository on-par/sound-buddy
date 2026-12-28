import Foundation
import Testing
@testable import SoundBuddyKit

private let tolerance = 1e-9

private func event(
    band: Band?, deviationDb: CoachingEvent.DataValue?, ruleType: CoachingEvent.RuleType = .bandDeviation
) -> CoachingEvent {
    CoachingEvent(
        id: "test-event", ruleType: ruleType, severity: .suggestion, band: band,
        message: "test", data: deviationDb.map { ["deviationDb": $0] }, source: .phoneMicEstimate, sessionTime: 1
    )
}

@Suite struct EQMoveSuggesterTests {
    /// Frequency and Q per coached band, recorded from the suggestion math
    /// before it moved here (the 0.9.0 launch), so the move changed no number
    /// Smart Mixing shows.
    static let golden: [(band: Band, freqHz: Double, q: Double)] = [
        (.subBass, 34.75601657498751, 0.8463503524180361),
        (.bass, 120.51191721487156, 0.629297781788372),
        (.lowMid, 351.5847227917385, 1.3868840179543467),
        (.mid, 990.90038160958, 0.6611579087469653),
        (.highMid, 2792.7367221118748, 1.3868840179543467),
        (.presence, 4853.220190164832, 2.5085808374225698),
        (.brilliance, 11118.085145408075, 0.7667471785495383),
    ]

    @Test func frequencyAndQMatchTheRecordedValuesForEveryBand() throws {
        #expect(Self.golden.map(\.band) == Band.allCases)
        for row in Self.golden {
            let suggestion = try #require(EQMoveSuggester.suggestion(for: event(band: row.band, deviationDb: .number(7))))
            #expect(abs(suggestion.freqHz - row.freqHz) < tolerance, "band \(row.band)")
            #expect(abs(suggestion.q - row.q) < tolerance, "band \(row.band)")
        }
    }

    @Test(
        "gain opposes the deviation, clamped to ±3 dB and snapped to 0.25 dB",
        arguments: [(7.0, -3.0), (-6.5, 3.0), (1.3, -1.25), (20.0, -3.0), (-0.1, 0.0), (10.0, -3.0), (-10.0, 3.0), (1.5, -1.5)]
    )
    func gain(deviation: Double, expected: Double) throws {
        for band in Band.allCases {
            let suggestion = try #require(EQMoveSuggester.suggestion(for: event(band: band, deviationDb: .number(deviation))))
            #expect(abs(suggestion.gainDb - expected) < tolerance, "band \(band)")
        }
    }

    @Test func frequencySitsInsideTheCoachedBand() throws {
        for band in Band.allCases {
            let suggestion = try #require(EQMoveSuggester.suggestion(for: event(band: band, deviationDb: .number(4))))
            #expect(suggestion.freqHz >= band.lowHz)
            #expect(suggestion.freqHz < band.highHz)
        }
    }

    @Test func centreAndQComeFromTheCoachedBandWidth() throws {
        for band in Band.allCases {
            let centre = (band.lowHz * band.highHz).squareRoot()
            let q = min(EQMoveSuggester.maxQ, max(EQMoveSuggester.minQ, centre / (band.highHz - band.lowHz)))
            let suggestion = try #require(EQMoveSuggester.suggestion(for: event(band: band, deviationDb: .number(4))))
            #expect(abs(suggestion.freqHz - EQStepGrid.snappedFreqHz(centre)) < tolerance)
            #expect(abs(suggestion.q - EQStepGrid.snappedQ(q)) < tolerance)
        }
    }

    @Test func gainNeverExceedsTheSafeStep() throws {
        for tenth in -200...200 where tenth != 0 {
            for band in Band.allCases {
                let suggestion = try #require(
                    EQMoveSuggester.suggestion(for: event(band: band, deviationDb: .number(Double(tenth) / 10)))
                )
                #expect(abs(suggestion.gainDb) <= EQMoveSuggester.maxGainDb + tolerance)
            }
        }
    }

    @Test func eventsThatAreNotUsableBandDeviationsGiveNoSuggestion() {
        #expect(EQMoveSuggester.suggestion(for: event(band: .bass, deviationDb: .number(4), ruleType: .harshness)) == nil)
        #expect(EQMoveSuggester.suggestion(for: event(band: nil, deviationDb: .number(4))) == nil)
        #expect(EQMoveSuggester.suggestion(for: event(band: .bass, deviationDb: nil)) == nil)
        #expect(EQMoveSuggester.suggestion(for: event(band: .bass, deviationDb: .string("4"))) == nil)
        #expect(EQMoveSuggester.suggestion(for: event(band: .bass, deviationDb: .number(0))) == nil)
        #expect(EQMoveSuggester.suggestion(for: event(band: .bass, deviationDb: .number(.nan))) == nil)
        #expect(EQMoveSuggester.suggestion(for: event(band: .bass, deviationDb: .number(.infinity))) == nil)
    }
}
