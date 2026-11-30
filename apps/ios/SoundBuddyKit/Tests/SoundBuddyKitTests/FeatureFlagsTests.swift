import Foundation
import Testing
@testable import SoundBuddyKit

@Suite("FeatureFlags")
struct FeatureFlagsTests {
    @Test("allOff has every flag off")
    func allOff() {
        for id in FeatureFlagId.allCases {
            #expect(!FeatureFlags.allOff.isEnabled(id))
        }
        #expect(FeatureFlagId.allCases.contains(.console))
        #expect(FeatureFlagId.console.rawValue == "console")
    }

    @Test(
        "resolve covers every build kind × store environment combination",
        arguments: [
            // Debug: always on, whatever StoreKit says.
            (true, false, nil as StoreEnvironment?, true),
            (true, false, .production as StoreEnvironment?, true),
            (true, false, .sandbox as StoreEnvironment?, true),
            (true, false, .xcode as StoreEnvironment?, true),
            (true, true, .production as StoreEnvironment?, true),
            // Default (App Store) build: always off. App Review reports
            // sandbox too, so sandbox must not turn anything on here.
            (false, false, nil as StoreEnvironment?, false),
            (false, false, .production as StoreEnvironment?, false),
            (false, false, .sandbox as StoreEnvironment?, false),
            (false, false, .xcode as StoreEnvironment?, false),
            // Console-preview (TestFlight tester) build: on only in sandbox.
            (false, true, nil as StoreEnvironment?, false),
            (false, true, .production as StoreEnvironment?, false),
            (false, true, .sandbox as StoreEnvironment?, true),
            (false, true, .xcode as StoreEnvironment?, false),
        ]
    )
    func resolveMatrix(
        isDebugBuild: Bool,
        isConsolePreviewBuild: Bool,
        storeEnvironment: StoreEnvironment?,
        expectedConsole: Bool
    ) {
        let environment = FeatureFlagEnvironment(
            isDebugBuild: isDebugBuild,
            isConsolePreviewBuild: isConsolePreviewBuild,
            storeEnvironment: storeEnvironment,
            launchArguments: []
        )
        #expect(FeatureFlags.resolve(environment).isEnabled(.console) == expectedConsole)
    }

    @Test(
        "launch argument override wins in Debug and preview builds",
        arguments: [
            (["-soundBuddyFeatures", "none"], true, false, nil as StoreEnvironment?, false),
            (["-soundBuddyFeatures", "NONE"], true, false, nil as StoreEnvironment?, false),
            (["-soundBuddyFeatures", ""], true, false, nil as StoreEnvironment?, false),
            (["-soundBuddyFeatures", "bogus"], true, false, nil as StoreEnvironment?, false),
            (["-soundBuddyFeatures"], true, false, nil as StoreEnvironment?, true),
            (["-coachingDemo"], true, false, nil as StoreEnvironment?, true),
            (["-soundBuddyFeatures", "console"], false, true, .production as StoreEnvironment?, true),
            (["-soundBuddyFeatures", "ALL"], false, true, nil as StoreEnvironment?, true),
            (["-soundBuddyFeatures", "Console, bogus"], false, true, .xcode as StoreEnvironment?, true),
            (["-soundBuddyFeatures", "none"], false, true, .sandbox as StoreEnvironment?, false),
            (["-soundBuddyFeatures"], false, true, .production as StoreEnvironment?, false),
        ]
    )
    func overrideWins(
        arguments: [String],
        isDebugBuild: Bool,
        isConsolePreviewBuild: Bool,
        storeEnvironment: StoreEnvironment?,
        expectedConsole: Bool
    ) {
        let environment = FeatureFlagEnvironment(
            isDebugBuild: isDebugBuild,
            isConsolePreviewBuild: isConsolePreviewBuild,
            storeEnvironment: storeEnvironment,
            launchArguments: arguments
        )
        #expect(FeatureFlags.resolve(environment).isEnabled(.console) == expectedConsole)
    }

    @Test(
        "nothing turns a flag on in the default (App Store) build",
        arguments: [
            ["-soundBuddyFeatures", "all"],
            ["-soundBuddyFeatures", "console"],
            ["-soundBuddyFeatures", "ALL"],
        ],
        [nil as StoreEnvironment?, .production, .sandbox, .xcode]
    )
    func defaultBuildIgnoresOverride(arguments: [String], storeEnvironment: StoreEnvironment?) {
        let environment = FeatureFlagEnvironment(
            isDebugBuild: false,
            isConsolePreviewBuild: false,
            storeEnvironment: storeEnvironment,
            launchArguments: arguments
        )
        #expect(FeatureFlags.resolve(environment) == .allOff)
    }

    @Test(
        "only a non-Debug preview build needs the StoreKit environment",
        arguments: [
            (false, false, false),
            (true, false, false),
            (true, true, false),
            (false, true, true),
        ]
    )
    func needsStoreEnvironment(isDebugBuild: Bool, isConsolePreviewBuild: Bool, expected: Bool) {
        #expect(
            FeatureFlags.needsStoreEnvironment(isDebugBuild: isDebugBuild, isConsolePreviewBuild: isConsolePreviewBuild)
                == expected
        )
    }

    @Test("needsStoreEnvironment is false whenever the store cannot change the answer")
    func needsStoreEnvironmentAgreesWithResolve() {
        for isDebugBuild in [false, true] {
            for isConsolePreviewBuild in [false, true] {
                let stores: [StoreEnvironment?] = [nil, .production, .sandbox, .xcode]
                let answers = Set(stores.map { store in
                    FeatureFlags.resolve(FeatureFlagEnvironment(
                        isDebugBuild: isDebugBuild,
                        isConsolePreviewBuild: isConsolePreviewBuild,
                        storeEnvironment: store,
                        launchArguments: []
                    )).isEnabled(.console)
                })
                let storeMatters = answers.count > 1
                #expect(
                    FeatureFlags.needsStoreEnvironment(isDebugBuild: isDebugBuild, isConsolePreviewBuild: isConsolePreviewBuild)
                        == storeMatters
                )
            }
        }
    }

    @Test("override returns nil without a well-formed argument")
    func overrideNil() {
        #expect(FeatureFlags.override(fromLaunchArguments: []) == nil)
        #expect(FeatureFlags.override(fromLaunchArguments: ["-soundBuddyFeatures"]) == nil)
    }

    @Test(
        "store environment parses AppStore.Environment raw values",
        arguments: [
            ("Production", .production as StoreEnvironment?),
            ("Sandbox", .sandbox as StoreEnvironment?),
            ("Xcode", .xcode as StoreEnvironment?),
            ("production", .production as StoreEnvironment?),
            ("sandbox", .sandbox as StoreEnvironment?),
            ("xcode", .xcode as StoreEnvironment?),
            ("Staging", nil as StoreEnvironment?),
            ("", nil as StoreEnvironment?),
        ]
    )
    func storeEnvironmentParse(rawValue: String, expected: StoreEnvironment?) {
        #expect(StoreEnvironment(rawValue: rawValue) == expected)
    }

    @Test("console settings copy")
    func settingsCopy() {
        #expect(ConsoleSettingsCopy.sectionTitle == "Console (beta)")
        #expect(!ConsoleSettingsCopy.footer.isEmpty)
    }
}
