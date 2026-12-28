import Foundation
import Testing
@testable import SoundBuddyKit

private let tightTolerance = 1e-6
private let qTolerance = 1e-5
private let exactStepTolerance = 1e-9

@Suite struct EQStepGridTests {
    @Test func positionsMapToUnits() {
        let freqFixtures: [(position: Double, expected: Double)] = [
            (0, 20), (0.25, 112.46826503806983), (0.5, 632.4555320336758),
            (0.75, 3556.5588200778457), (1, 20000),
        ]
        for f in freqFixtures {
            #expect(abs(EQStepGrid.freqHz(position: f.position) - f.expected) < tightTolerance)
        }

        let gainFixtures: [(position: Double, expected: Double)] = [
            (0, -15), (0.25, -7.5), (0.5, 0), (0.75, 7.5), (1, 15),
        ]
        for f in gainFixtures {
            #expect(abs(EQStepGrid.gainDb(position: f.position) - f.expected) < tightTolerance)
        }

        let qFixtures: [(position: Double, expected: Double)] = [
            (0, 10), (0.25, 4.161791), (0.5, 1.732051), (0.75, 0.720843), (1, 0.3),
        ]
        for f in qFixtures {
            #expect(abs(EQStepGrid.q(position: f.position) - f.expected) < qTolerance)
        }
    }

    @Test func snappingLandsOnTheNearestStep() {
        #expect(abs(EQStepGrid.snappedFreqHz(1000) - 20 * pow(1000, 113.0 / 200)) < tightTolerance)
        #expect(abs(EQStepGrid.snappedGainDb(-3.1) - (-3.0)) < tightTolerance)
        #expect(abs(EQStepGrid.snappedQ(2.0) - 10 * pow(0.03, 33.0 / 71)) < tightTolerance)

        assertNearestStep(unit: 1000, snapped: EQStepGrid.snappedFreqHz(1000), toUnit: EQStepGrid.freqHz, stepCount: EQStepGrid.freqStepCount)
        assertNearestStep(unit: -3.1, snapped: EQStepGrid.snappedGainDb(-3.1), toUnit: EQStepGrid.gainDb, stepCount: EQStepGrid.gainStepCount)
        assertNearestStep(unit: 2.0, snapped: EQStepGrid.snappedQ(2.0), toUnit: EQStepGrid.q, stepCount: EQStepGrid.qStepCount)
    }

    /// The snapped value is no further from `unit` than any other grid point.
    private func assertNearestStep(unit: Double, snapped: Double, toUnit: (Double) -> Double, stepCount: Int) {
        let steps = Double(stepCount - 1)
        let error = abs(unit - snapped)
        for index in 0..<stepCount {
            #expect(error <= abs(unit - toUnit(Double(index) / steps)) + exactStepTolerance)
        }
    }

    @Test func valuesAlreadyOnAStepStayPut() {
        assertStable(stepCount: EQStepGrid.freqStepCount, toUnit: EQStepGrid.freqHz, snap: EQStepGrid.snappedFreqHz)
        assertStable(stepCount: EQStepGrid.gainStepCount, toUnit: EQStepGrid.gainDb, snap: EQStepGrid.snappedGainDb)
        assertStable(stepCount: EQStepGrid.qStepCount, toUnit: EQStepGrid.q, snap: EQStepGrid.snappedQ)
    }

    private func assertStable(stepCount: Int, toUnit: (Double) -> Double, snap: (Double) -> Double) {
        let steps = Double(stepCount - 1)
        for index in 0..<stepCount {
            let unit = toUnit(Double(index) / steps)
            #expect(abs(snap(unit) - unit) < tightTolerance)
        }
    }

    @Test func outOfRangeValuesClampToTheEnds() {
        #expect(abs(EQStepGrid.snappedFreqHz(5) - 20) < tightTolerance)
        #expect(abs(EQStepGrid.snappedFreqHz(50_000) - 20_000) < tightTolerance)
        #expect(abs(EQStepGrid.snappedGainDb(20) - 15) < tightTolerance)
        #expect(abs(EQStepGrid.snappedGainDb(-20) - (-15)) < tightTolerance)
        #expect(abs(EQStepGrid.snappedQ(100) - 10) < tightTolerance)
        #expect(abs(EQStepGrid.snappedQ(0.01) - 0.3) < tightTolerance)
    }

    @Test func nanAndNonPositiveValuesAreNeutral() {
        #expect(abs(EQStepGrid.snappedFreqHz(.nan) - 20) < tightTolerance)
        #expect(abs(EQStepGrid.snappedFreqHz(0) - 20) < tightTolerance)
        #expect(abs(EQStepGrid.snappedFreqHz(-1) - 20) < tightTolerance)
        #expect(abs(EQStepGrid.snappedGainDb(.nan)) < tightTolerance)
        #expect(abs(EQStepGrid.snappedQ(.nan) - 10) < tightTolerance)
        #expect(abs(EQStepGrid.snappedQ(0) - 10) < tightTolerance)
    }

    @Test func stepCounts() {
        #expect(EQStepGrid.freqStepCount == 201)
        #expect(EQStepGrid.qStepCount == 72)
        #expect(EQStepGrid.gainStepCount == 121)
    }
}
