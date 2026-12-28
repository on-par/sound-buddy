import Foundation

/// The step grid Smart Mixing snaps a suggested EQ move to: the frequency,
/// gain and Q steps a typical digital mixer's parametric EQ offers. A
/// suggestion that lands on a step can be dialed in exactly, so the numbers
/// on screen are numbers the engineer can reach.
public enum EQStepGrid {
    private static let freqMinHz = 20.0
    private static let freqSpanRatio = 1000.0
    private static let gainCenterPosition = 0.5
    private static let gainSpanDb = 30.0
    private static let qMax = 10.0
    private static let qDecayRatio = 0.03

    /// Frequency sweep: log-spaced 20 Hz to 20 kHz in 201 steps.
    public static let freqStepCount = 201
    /// Gain: −15 to +15 dB in 0.25 dB steps.
    public static let gainStepDb = 0.25
    /// Q sweep: log-spaced 10 down to 0.3 in 72 steps.
    public static let qStepCount = 72

    public static let gainStepCount = Int((gainSpanDb / gainStepDb).rounded()) + 1

    /// Frequency at `position` (0...1) along the sweep.
    static func freqHz(position: Double) -> Double {
        freqMinHz * pow(freqSpanRatio, position)
    }

    /// Gain at `position` (0...1) along the range.
    static func gainDb(position: Double) -> Double {
        (position - gainCenterPosition) * gainSpanDb
    }

    /// Q at `position` (0...1) along the sweep.
    static func q(position: Double) -> Double {
        qMax * pow(qDecayRatio, position)
    }

    /// `hz` moved to the nearest frequency step, clamped to 20 Hz-20 kHz.
    /// NaN or non-positive `hz` gives the bottom of the sweep rather than
    /// passing a NaN through `log`.
    public static func snappedFreqHz(_ hz: Double) -> Double {
        guard !hz.isNaN, hz > 0 else { return freqHz(position: 0) }
        return freqHz(position: snap(log(hz / freqMinHz) / log(freqSpanRatio), stepCount: freqStepCount))
    }

    /// `db` moved to the nearest gain step, clamped to ±15 dB. NaN gives 0 dB.
    public static func snappedGainDb(_ db: Double) -> Double {
        guard !db.isNaN else { return gainDb(position: gainCenterPosition) }
        return gainDb(position: snap(db / gainSpanDb + gainCenterPosition, stepCount: gainStepCount))
    }

    /// `q` moved to the nearest Q step, clamped to 0.3-10. NaN or
    /// non-positive `q` gives Q 10 rather than passing a NaN through `log`.
    public static func snappedQ(_ q: Double) -> Double {
        guard !q.isNaN, q > 0 else { return self.q(position: 0) }
        return self.q(position: snap(log(q / qMax) / log(qDecayRatio), stepCount: qStepCount))
    }

    /// Clamps `position` to 0...1, then rounds to the nearest of `stepCount`
    /// evenly spaced positions.
    private static func snap(_ position: Double, stepCount: Int) -> Double {
        let clamped = min(1, max(0, position))
        let steps = Double(stepCount - 1)
        return (clamped * steps).rounded() / steps
    }
}
