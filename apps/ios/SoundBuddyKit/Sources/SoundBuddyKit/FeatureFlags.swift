import Foundation

/// Mirrors `app/electron/feature-flags.ts` (ADR-0148) per ADR-0161 §8: every
/// flag defaults to off, is resolved once at launch, is never persisted
/// (no UserDefaults / AppStorage), and has no user-facing toggle. iOS has
/// only the `console` id today; new ids are added to `FeatureFlagId` in one
/// line.
public enum FeatureFlagId: String, CaseIterable, Sendable {
    /// Settings > "Console (beta)" and, in later slices, the M32/X32 console link.
    case console
}

/// Where StoreKit says this binary was installed from. Raw values match
/// `AppStore.Environment.rawValue` ("Production", "Sandbox", "Xcode").
/// TestFlight and App Review both report sandbox, so this alone cannot tell
/// a tester from a reviewer; it only matters for a console-preview build
/// (ADR-0161 §8, 2026-11-30 amendment).
public enum StoreEnvironment: Equatable, Sendable {
    case production
    case sandbox
    case xcode

    /// Case-insensitive; unknown or empty raw values (e.g. a future
    /// StoreKit case, or `""`) map to nil, which `resolve` treats as "not
    /// sandbox".
    public init?(rawValue: String) {
        switch rawValue.lowercased() {
        case "production": self = .production
        case "sandbox": self = .sandbox
        case "xcode": self = .xcode
        default: return nil
        }
    }
}

/// The inputs `FeatureFlags.resolve` needs, injected so the resolver stays
/// pure and testable without StoreKit or a real process environment.
public struct FeatureFlagEnvironment: Equatable, Sendable {
    public let isDebugBuild: Bool
    /// True only in an archive built with the `SOUNDBUDDY_CONSOLE_PREVIEW`
    /// compile condition (`testflight.sh --console-preview`). The default
    /// archive, the one submitted to App Review, is false.
    public let isConsolePreviewBuild: Bool
    public let storeEnvironment: StoreEnvironment?
    public let launchArguments: [String]

    public init(
        isDebugBuild: Bool,
        isConsolePreviewBuild: Bool,
        storeEnvironment: StoreEnvironment?,
        launchArguments: [String]
    ) {
        self.isDebugBuild = isDebugBuild
        self.isConsolePreviewBuild = isConsolePreviewBuild
        self.storeEnvironment = storeEnvironment
        self.launchArguments = launchArguments
    }
}

/// An immutable, resolved set of flags. Only `resolve`, `override`, `allOff`
/// and `allOn` can produce a value, so there is no setter anywhere that
/// could persist or toggle one.
public struct FeatureFlags: Equatable, Sendable {
    /// Launch argument UI tests use: `-soundBuddyFeatures all|none|<id,id>`.
    public static let launchArgument = "-soundBuddyFeatures"
    private static let allToken = "all"
    private static let noneToken = "none"

    private let enabled: Set<FeatureFlagId>

    private init(enabled: Set<FeatureFlagId>) {
        self.enabled = enabled
    }

    public static let allOff = FeatureFlags(enabled: [])
    public static let allOn = FeatureFlags(enabled: Set(FeatureFlagId.allCases))

    public func isEnabled(_ id: FeatureFlagId) -> Bool {
        switch id {
        case .console: return enabled.contains(.console)
        }
    }

    /// `nil` when `launchArgument` is absent or is the last argument with no
    /// value, which falls through to the build/store rules in `resolve`.
    public static func override(fromLaunchArguments arguments: [String]) -> FeatureFlags? {
        guard let flagIndex = arguments.firstIndex(of: launchArgument), flagIndex + 1 < arguments.count else {
            return nil
        }
        let tokens = Set(
            arguments[flagIndex + 1]
                .lowercased()
                .split(whereSeparator: { $0 == "," || $0.isWhitespace })
                .map(String.init)
        )
        if tokens.isEmpty || tokens.contains(noneToken) {
            return .allOff
        }
        if tokens.contains(allToken) {
            return .allOn
        }
        return FeatureFlags(enabled: Set(FeatureFlagId.allCases.filter { tokens.contains($0.rawValue.lowercased()) }))
    }

    /// Precedence (ADR-0161 §8, 2026-11-30 amendment):
    /// 1. A default (App Store) build, neither Debug nor console preview, is
    ///    always all-off. No launch argument and no store environment turns
    ///    a flag on in the binary App Review sees.
    /// 2. Otherwise a well-formed launch-argument override wins.
    /// 3. Otherwise Debug is all-on.
    /// 4. Otherwise a console-preview build is all-on only in sandbox
    ///    (TestFlight). A preview binary that reached production stays dark.
    /// 5. Otherwise all-off.
    public static func resolve(_ environment: FeatureFlagEnvironment) -> FeatureFlags {
        guard environment.isDebugBuild || environment.isConsolePreviewBuild else {
            return .allOff
        }
        if let override = override(fromLaunchArguments: environment.launchArguments) {
            return override
        }
        if environment.isDebugBuild {
            return .allOn
        }
        return environment.storeEnvironment == .sandbox ? .allOn : .allOff
    }

    /// Whether the app should ask StoreKit (`AppTransaction.shared`) for the
    /// store environment at all. Only a non-Debug console-preview build's
    /// answer depends on it; skipping the call elsewhere avoids a possible
    /// App Store sign-in prompt for no purpose.
    public static func needsStoreEnvironment(isDebugBuild: Bool, isConsolePreviewBuild: Bool) -> Bool {
        !isDebugBuild && isConsolePreviewBuild
    }
}

/// Settings copy for the flag-gated "Console (beta)" section.
public enum ConsoleSettingsCopy {
    public static let sectionTitle = "Console (beta)"
    public static let footer = "Console features for testers. Access is granted only from the connect screen; this section can only revoke it."
}
