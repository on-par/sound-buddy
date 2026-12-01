import Foundation
import Testing
@testable import SoundBuddyKit

@Suite("ConsoleSurfaces")
struct ConsoleSurfacesTests {
    private static func flags(debug: Bool, preview: Bool, store: StoreEnvironment?, arguments: [String] = []) -> FeatureFlags {
        FeatureFlags.resolve(FeatureFlagEnvironment(
            isDebugBuild: debug,
            isConsolePreviewBuild: preview,
            storeEnvironment: store,
            launchArguments: arguments
        ))
    }

    private static func everySurface(_ surfaces: ConsoleSurfaces) -> [Bool] {
        [surfaces.showsMixChannels, surfaces.showsMixMeterLine, surfaces.showsUnreleasedFooter, surfaces.showsApplyCopy]
    }

    @Test(
        "the App Store build shows none of the console-only surfaces",
        arguments: [nil as StoreEnvironment?, .production, .sandbox, .xcode]
    )
    func appStoreBuildShowsNone(store: StoreEnvironment?) {
        let surfaces = ConsoleSurfaces(flags: Self.flags(debug: false, preview: false, store: store))
        #expect(Self.everySurface(surfaces) == [false, false, false, false])
        #expect(surfaces == .hidden)
    }

    @Test("a launch argument cannot reveal them in the App Store build")
    func appStoreBuildIgnoresOverride() {
        let surfaces = ConsoleSurfaces(flags: Self.flags(debug: false, preview: false, store: .sandbox, arguments: ["-soundBuddyFeatures", "all"]))
        #expect(surfaces == .hidden)
    }

    @Test("a console-preview build in TestFlight shows every surface as today")
    func previewSandboxShowsAll() {
        let surfaces = ConsoleSurfaces(flags: Self.flags(debug: false, preview: true, store: .sandbox))
        #expect(Self.everySurface(surfaces) == [true, true, true, true])
    }

    @Test("a console-preview build outside sandbox stays dark", arguments: [nil as StoreEnvironment?, .production, .xcode])
    func previewElsewhereHidden(store: StoreEnvironment?) {
        #expect(ConsoleSurfaces(flags: Self.flags(debug: false, preview: true, store: store)) == .hidden)
    }

    @Test("Debug shows every surface; Debug with -soundBuddyFeatures none matches the App Store build")
    func debug() {
        #expect(Self.everySurface(ConsoleSurfaces(flags: Self.flags(debug: true, preview: false, store: nil))) == [true, true, true, true])
        #expect(ConsoleSurfaces(flags: Self.flags(debug: true, preview: false, store: nil, arguments: ["-soundBuddyFeatures", "none"])) == .hidden)
    }

    @Test("every surface follows the console flag")
    func followsConsoleFlag() {
        #expect(ConsoleSurfaces(flags: .allOn) == .shown)
        #expect(ConsoleSurfaces(flags: .allOff) == .hidden)
        #expect(Self.everySurface(.shown).allSatisfy { $0 })
        #expect(Self.everySurface(.hidden).allSatisfy { !$0 })
    }

    @Test("the move subtitle never points at an Apply button the build does not have")
    func subtitleWithoutApply() {
        #expect(ConsoleSurfaceCopy.moveSubtitleWithoutConsole.range(of: "apply", options: .caseInsensitive) == nil)
        #expect(!ConsoleSurfaceCopy.moveSubtitleWithoutConsole.isEmpty)
    }
}
