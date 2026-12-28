import Foundation
import Testing
@testable import SoundBuddyKit

private final class MemoryReviewStorage: ReviewPromptStorage {
    var usageDays: [String] = []
    var promptedVersion: String?
}

private final class Clock {
    var now: Date
    init(_ now: Date) { self.now = now }
}

private func utcCalendar() -> Calendar {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(identifier: "UTC")!
    return calendar
}

/// 2026-12-28 12:00:00 UTC.
private let noon = Date(timeIntervalSince1970: 1_798_459_200)
private let hour: TimeInterval = 3_600
private let day: TimeInterval = 86_400

@Suite("ReviewPromptPolicy")
struct ReviewPromptPolicyTests {
    @Test("asks after three separate days")
    func threshold() {
        #expect(ReviewPromptPolicy.requiredUsageDays == 3)
    }

    @Test("a day key is the calendar date in the injected calendar's time zone")
    func dayKey() {
        #expect(ReviewPromptPolicy.dayKey(for: noon, calendar: utcCalendar()) == "2026-12-28")
        var tokyo = utcCalendar()
        tokyo.timeZone = TimeZone(identifier: "Asia/Tokyo")!
        // 20:00 UTC is already the 29th in Tokyo (UTC+9).
        #expect(ReviewPromptPolicy.dayKey(for: noon + 8 * hour, calendar: tokyo) == "2026-12-29")
        #expect(ReviewPromptPolicy.dayKey(for: Date(timeIntervalSince1970: 0), calendar: utcCalendar()) == "1970-01-01")
    }

    @Test("recording the same day twice keeps one entry")
    func dedupe() {
        let once = ReviewPromptPolicy.recording("2026-12-28", in: [])
        #expect(once == ["2026-12-28"])
        #expect(ReviewPromptPolicy.recording("2026-12-28", in: once) == once)
    }

    @Test("recording stops growing once the threshold is reached")
    func capped() {
        let full = ["2026-12-26", "2026-12-27", "2026-12-28"]
        #expect(ReviewPromptPolicy.recording("2026-12-29", in: full) == full)
    }

    @Test(
        "prompts only with enough days, a known version, and no prompt yet for that version",
        arguments: [
            (3, nil as String?, "0.9.0" as String?, true),
            (4, nil, "0.9.0", true),
            (2, nil, "0.9.0", false),
            (0, nil, "0.9.0", false),
            (3, "0.9.0", "0.9.0", false),
            (3, "0.8.0", "0.9.0", true),
            (3, nil, nil, false),
            (3, nil, "", false),
        ]
    )
    func decision(days: Int, prompted: String?, version: String?, expected: Bool) {
        let usage = (0..<days).map { "day-\($0)" }
        #expect(ReviewPromptPolicy.shouldPrompt(usageDays: usage, promptedVersion: prompted, version: version) == expected)
    }
}

@Suite("ReviewPromptGate")
struct ReviewPromptGateTests {
    private func makeGate(
        storage: MemoryReviewStorage = MemoryReviewStorage(),
        version: String? = "0.9.0",
        clock: Clock
    ) -> ReviewPromptGate {
        ReviewPromptGate(storage: storage, version: version, calendar: utcCalendar(), now: { clock.now })
    }

    @Test("does not ask on the first or second day of use")
    func tooEarly() {
        let clock = Clock(noon)
        let gate = makeGate(clock: clock)
        gate.recordUse()
        #expect(gate.settingsDismissed() == false)
        clock.now = noon + day
        gate.recordUse()
        #expect(gate.settingsDismissed() == false)
    }

    @Test("many uses on one calendar day count once")
    func sameDay() {
        let clock = Clock(noon)
        let storage = MemoryReviewStorage()
        let gate = makeGate(storage: storage, clock: clock)
        for offset in [0, hour, 2 * hour, 11 * hour] {
            clock.now = noon + offset
            gate.recordUse()
        }
        #expect(storage.usageDays == ["2026-12-28"])
        #expect(gate.settingsDismissed() == false)
    }

    @Test("asks at the Settings dismissal on the third separate day, then not again for that version")
    func thirdDay() {
        let clock = Clock(noon)
        let storage = MemoryReviewStorage()
        let gate = makeGate(storage: storage, clock: clock)
        gate.recordUse()
        clock.now = noon + day
        gate.recordUse()
        // Days need not be consecutive.
        clock.now = noon + 5 * day
        gate.recordUse()
        #expect(storage.promptedVersion == nil, "recording use alone never asks")
        #expect(gate.settingsDismissed() == true)
        #expect(storage.promptedVersion == "0.9.0")
        #expect(gate.settingsDismissed() == false)
        clock.now = noon + 30 * day
        gate.recordUse()
        #expect(gate.settingsDismissed() == false)
    }

    @Test("closing Settings counts as use on that day")
    func dismissalCountsAsUse() {
        let clock = Clock(noon)
        let storage = MemoryReviewStorage()
        let gate = makeGate(storage: storage, clock: clock)
        #expect(gate.settingsDismissed() == false)
        clock.now = noon + day
        #expect(gate.settingsDismissed() == false)
        clock.now = noon + 2 * day
        #expect(gate.settingsDismissed() == true)
    }

    @Test("a new app version may ask once more, using the days already counted")
    func newVersion() {
        let clock = Clock(noon)
        let storage = MemoryReviewStorage()
        storage.usageDays = ["2026-12-01", "2026-12-02", "2026-12-03"]
        storage.promptedVersion = "0.9.0"
        #expect(makeGate(storage: storage, version: "0.9.0", clock: clock).settingsDismissed() == false)
        let next = makeGate(storage: storage, version: "0.9.1", clock: clock)
        #expect(next.settingsDismissed() == true)
        #expect(storage.promptedVersion == "0.9.1")
        #expect(next.settingsDismissed() == false)
    }

    @Test("never asks when the version is unknown", arguments: [nil as String?, ""])
    func unknownVersion(version: String?) {
        let storage = MemoryReviewStorage()
        storage.usageDays = ["a", "b", "c"]
        let gate = makeGate(storage: storage, version: version, clock: Clock(noon))
        #expect(gate.settingsDismissed() == false)
        #expect(storage.promptedVersion == nil)
    }
}

@Suite("UserDefaultsReviewPromptStorage")
struct UserDefaultsReviewPromptStorageTests {
    @Test("starts empty and persists days and the prompted version across instances")
    func persists() throws {
        let suite = "ReviewPromptTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        let first = UserDefaultsReviewPromptStorage(defaults: defaults)
        #expect(first.usageDays == [])
        #expect(first.promptedVersion == nil)
        first.usageDays = ["2026-12-27", "2026-12-28"]
        first.promptedVersion = "0.9.0"

        let second = UserDefaultsReviewPromptStorage(defaults: defaults)
        #expect(second.usageDays == ["2026-12-27", "2026-12-28"])
        #expect(second.promptedVersion == "0.9.0")
        #expect(defaults.stringArray(forKey: UserDefaultsReviewPromptStorage.usageDaysKey) == ["2026-12-27", "2026-12-28"])
        #expect(defaults.string(forKey: UserDefaultsReviewPromptStorage.promptedVersionKey) == "0.9.0")

        second.promptedVersion = nil
        #expect(first.promptedVersion == nil)
    }

    @Test("a gate over real defaults asks once on the third day")
    func endToEnd() throws {
        let suite = "ReviewPromptTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let clock = Clock(noon)
        func gate() -> ReviewPromptGate {
            ReviewPromptGate(
                storage: UserDefaultsReviewPromptStorage(defaults: defaults),
                version: "0.9.0",
                calendar: utcCalendar(),
                now: { clock.now }
            )
        }
        gate().recordUse()
        clock.now = noon + day
        gate().recordUse()
        clock.now = noon + 2 * day
        #expect(gate().settingsDismissed() == true)
        #expect(gate().settingsDismissed() == false)
    }
}

@Suite("Review prompt launch option")
struct ReviewPromptLaunchOptionTests {
    @Test("-forceReviewPrompt forces the ask at Settings dismissal; nothing else does")
    func flag() {
        #expect(DebugLaunchOptions.forcesReviewPrompt(["-openSettings", "-forceReviewPrompt"]))
        #expect(!DebugLaunchOptions.forcesReviewPrompt(["-openSettings"]))
        #expect(!DebugLaunchOptions.forcesReviewPrompt([]))
    }
}
