import Foundation

/// The numbers Smart Mixing shows for the selected tip: frequency, Q and
/// gain. The engineer makes the move on their own mixer.
public struct SmartMixingMove: Equatable, Sendable {
    public let freqHz: Double
    public let q: Double
    public let gainDb: Double

    init(suggestion: EQMoveSuggestion) {
        freqHz = suggestion.freqHz
        q = suggestion.q
        gainDb = suggestion.gainDb
    }

    public var freqText: String { SmartMixingFormat.freqText(freqHz) }
    public var qText: String { String(format: SmartMixingFormat.oneDecimal, q) }
    public var gainText: String { SmartMixingFormat.signedDb(gainDb) }
}

public struct SmartMixingModel: Equatable, Sendable {
    public let selected: CoachingEvent?
    public let move: SmartMixingMove?
    public let next: CoachingEvent?

    public init(events: [CoachingEvent], selectedID: String?, dismissedIDs: Set<String>) {
        let eligible = events.filter { !dismissedIDs.contains($0.id) }
        let chosen = eligible.first { $0.id == selectedID } ?? eligible.first
        selected = chosen
        next = chosen.flatMap { Self.following($0, in: eligible) }
        move = chosen.flatMap(EQMoveSuggester.suggestion(for:)).map(SmartMixingMove.init(suggestion:))
    }

    public var diagnosis: String? { selected?.message }

    private static func following(_ event: CoachingEvent, in eligible: [CoachingEvent]) -> CoachingEvent? {
        guard let index = eligible.firstIndex(of: event), eligible.count > 1 else { return nil }
        return eligible[(index + 1) % eligible.count]
    }
}

public struct SmartMixingSelection: Equatable, Sendable {
    public private(set) var selectedID: String?
    public private(set) var dismissedIDs: Set<String> = []

    public init() {}

    public mutating func select(_ id: String) {
        selectedID = id
        dismissedIDs.remove(id)
    }

    public mutating func dismiss(_ id: String) {
        dismissedIDs.insert(id)
        if selectedID == id {
            selectedID = nil
        }
    }

    public mutating func prune(keeping events: [CoachingEvent]) {
        dismissedIDs.formIntersection(events.map(\.id))
    }
}

public enum SmartMixingCopy {
    public static let title = "Smart Mixing"
    public static let subtitle = "On-device suggestions. Make the move on your console."
    public static let badge = "On-device rules"
    public static let badgeDetail = "Suggestions come from rules on this device."
    /// Where the diagnosis came from. Same wording as the Analyze honesty
    /// cue, so an iPad never says "Phone".
    public static func diagnosisSource(isPad: Bool) -> String {
        AnalyzeModel.honestyCue(isPad: isPad)
    }
    public static let mainLRTag = "MAIN LR"
    public static let proposed = "Proposed"
    public static let safeStep = "Inside the ±3 dB safe step"
    public static let dismiss = "Dismiss"
    public static let next = "Next"
    public static let empty = "No move to review. Sound Buddy suggests one when a band stays off target."

    public static func moveTitle(gainDb: Double, band: Band?) -> String {
        let verb = gainDb < 0 ? "Cut" : "Boost"
        guard let band else { return verb }
        return "\(verb) \(band.label.lowercased())"
    }
}

public enum SmartMixingFormat {
    static let oneDecimal = "%.1f"
    static let zeroEpsilonDb = 0.05
    static let minusSign = "\u{2212}"
    static let deviationKey = "deviationDb"
    static let kilohertzThresholdHz = 1000.0

    public static func signedDb(_ db: Double) -> String {
        guard abs(db) >= zeroEpsilonDb else { return "0.0 dB" }
        let sign = db < 0 ? minusSign : "+"
        return sign + String(format: oneDecimal, abs(db)) + " dB"
    }

    /// "80 Hz" below 1 kHz, "2.5 kHz" from there up.
    public static func freqText(_ hz: Double) -> String {
        hz < kilohertzThresholdHz
            ? String(format: "%.0f Hz", hz)
            : String(format: "%.1f kHz", hz / kilohertzThresholdHz)
    }

    static func deviationDb(of event: CoachingEvent) -> Double? {
        guard let value = event.data?[deviationKey], case .number(let deviation) = value,
              deviation.isFinite, deviation != 0
        else { return nil }
        return deviation
    }
}
