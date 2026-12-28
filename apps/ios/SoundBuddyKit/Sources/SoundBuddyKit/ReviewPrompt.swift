import Foundation

/// What the rating prompt remembers between launches.
public protocol ReviewPromptStorage: AnyObject {
    /// Distinct calendar days the app was used, as `ReviewPromptPolicy.dayKey`s.
    var usageDays: [String] { get set }
    /// The app version the user was last asked on.
    var promptedVersion: String? { get set }
}

/// When to show Apple's rating prompt: after the app has been used on
/// `requiredUsageDays` separate calendar days, and at most once per app
/// version. Pure decisions; `ReviewPromptGate` adds the clock and storage.
public enum ReviewPromptPolicy {
    public static let requiredUsageDays = 3

    /// The calendar date of `date` in `calendar`'s time zone, as "yyyy-MM-dd".
    public static func dayKey(for date: Date, calendar: Calendar) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    /// `days` with `day` added, unless it is already there or the threshold
    /// is already met (no need to keep a longer history than the decision uses).
    public static func recording(_ day: String, in days: [String]) -> [String] {
        guard days.count < requiredUsageDays, !days.contains(day) else { return days }
        return days + [day]
    }

    public static func shouldPrompt(usageDays: [String], promptedVersion: String?, version: String?) -> Bool {
        guard let version, !version.isEmpty else { return false }
        return usageDays.count >= requiredUsageDays && promptedVersion != version
    }
}

/// Counts days of use and answers the one question the app asks: "the user
/// just closed Settings, may I ask for a rating now?" Closing Settings is the
/// only moment that can say yes, so a prompt never lands on a live mix.
public final class ReviewPromptGate {
    private let storage: ReviewPromptStorage
    private let version: String?
    private let calendar: Calendar
    private let now: () -> Date

    public init(
        storage: ReviewPromptStorage,
        version: String?,
        calendar: Calendar = .current,
        now: @escaping () -> Date = Date.init
    ) {
        self.storage = storage
        self.version = version
        self.calendar = calendar
        self.now = now
    }

    /// Call when the app comes to the foreground. Never asks for anything.
    public func recordUse() {
        let today = ReviewPromptPolicy.dayKey(for: now(), calendar: calendar)
        let days = storage.usageDays
        let updated = ReviewPromptPolicy.recording(today, in: days)
        if updated != days { storage.usageDays = updated }
    }

    /// Call when the Settings sheet has closed. `true` means request the
    /// rating prompt now; the version is marked as asked before returning,
    /// so the next call for this version says `false`.
    public func settingsDismissed() -> Bool {
        recordUse()
        guard ReviewPromptPolicy.shouldPrompt(
            usageDays: storage.usageDays,
            promptedVersion: storage.promptedVersion,
            version: version
        ) else { return false }
        storage.promptedVersion = version
        return true
    }
}

/// `ReviewPromptStorage` in an injected UserDefaults (the privacy manifest
/// declares UserDefaults with reason CA92.1).
public final class UserDefaultsReviewPromptStorage: ReviewPromptStorage {
    public static let usageDaysKey = "reviewPromptUsageDays"
    public static let promptedVersionKey = "reviewPromptPromptedVersion"

    private let defaults: UserDefaults

    public init(defaults: UserDefaults) {
        self.defaults = defaults
    }

    public var usageDays: [String] {
        get { defaults.stringArray(forKey: Self.usageDaysKey) ?? [] }
        set { defaults.set(newValue, forKey: Self.usageDaysKey) }
    }

    public var promptedVersion: String? {
        get { defaults.string(forKey: Self.promptedVersionKey) }
        set { defaults.set(newValue, forKey: Self.promptedVersionKey) }
    }
}

extension DebugLaunchOptions {
    /// `-forceReviewPrompt`: closing Settings always requests the rating
    /// prompt, whatever the day count or version. DEBUG only in the app.
    public static let forceReviewPromptFlag = "-forceReviewPrompt"

    public static func forcesReviewPrompt(_ arguments: [String]) -> Bool {
        arguments.contains(forceReviewPromptFlag)
    }
}
