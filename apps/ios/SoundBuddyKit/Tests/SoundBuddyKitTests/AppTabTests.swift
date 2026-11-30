import Foundation
import Testing
@testable import SoundBuddyKit

@Suite("AppTab")
struct AppTabTests {
    @Test func tabsAreAnalyzeMixSmartMixingInOrder() {
        #expect(AppTab.allCases == [.analyze, .mix, .smartMixing])
    }

    @Test func launchDefaultIsAnalyze() {
        #expect(AppTab.launchDefault == .analyze)
    }

    @Test(
        "symbols",
        arguments: [
            (AppTab.analyze, "waveform.path.ecg"),
            (AppTab.mix, "slider.vertical.3"),
            (AppTab.smartMixing, "sparkles"),
        ]
    )
    func symbol(tab: AppTab, symbol: String) {
        #expect(tab.symbolName == symbol)
    }

    @Test func everyTabHasADistinctNonEmptyTitle() {
        let titles = AppTab.allCases.map(\.title)
        #expect(titles.allSatisfy { !$0.isEmpty })
        #expect(Set(titles).count == titles.count)
    }

    @Test func accessibilityIdentifiersAreStableAndDistinct() {
        let identifiers = AppTab.allCases.map(\.accessibilityIdentifier)
        #expect(identifiers == ["tab.analyze", "tab.mix", "tab.smartMixing"])
    }
}

@Suite("SmartMixingPresentation")
struct SmartMixingPresentationTests {
    @Test(
        "Review fix opens a sheet on compact width, the rail when Mix shows it, the Smart Mixing tab otherwise",
        arguments: [
            (false, false, AppTab.analyze, SmartMixingPresentation.sheet),
            (false, false, AppTab.mix, SmartMixingPresentation.sheet),
            (false, false, AppTab.smartMixing, SmartMixingPresentation.smartMixingTab),
            (true, false, AppTab.analyze, SmartMixingPresentation.smartMixingTab),
            (true, false, AppTab.mix, SmartMixingPresentation.smartMixingTab),
            (true, true, AppTab.mix, SmartMixingPresentation.rail),
            (true, true, AppTab.analyze, SmartMixingPresentation.smartMixingTab),
            (true, true, AppTab.smartMixing, SmartMixingPresentation.smartMixingTab),
        ]
    )
    func reviewFix(isRegularWidth: Bool, mixShowsRail: Bool, tab: AppTab, expected: SmartMixingPresentation) {
        #expect(SmartMixingPresentation.forReviewFix(isRegularWidth: isRegularWidth, mixShowsRail: mixShowsRail, from: tab) == expected)
    }

    @Test func reviewFixIsOfferedOnlyOnBandDeviationCards() {
        let band = CoachingEvent(
            id: "a", ruleType: .bandDeviation, severity: .suggestion, band: .bass,
            message: "m", data: nil, source: .phoneMicEstimate, sessionTime: 0
        )
        let noBand = CoachingEvent(
            id: "b", ruleType: .bandDeviation, severity: .suggestion, band: nil,
            message: "m", data: nil, source: .phoneMicEstimate, sessionTime: 0
        )
        let other = CoachingEvent(
            id: "c", ruleType: .harshness, severity: .warning, band: .presence,
            message: "m", data: nil, source: .phoneMicEstimate, sessionTime: 0
        )
        #expect(SmartMixingPresentation.offersReviewFix(for: band))
        #expect(!SmartMixingPresentation.offersReviewFix(for: noBand))
        #expect(!SmartMixingPresentation.offersReviewFix(for: other))
    }

    @Test func showMoreAlwaysSelectsTheSmartMixingTab() {
        #expect(SmartMixingPresentation.forShowMore == .smartMixingTab)
    }
}

@Suite("DebugLaunchOptions tabs and Smart Mixing proofs")
struct DebugLaunchOptionsTabsTests {
    @Test(
        "-startTab picks a tab; anything else is nil",
        arguments: [
            (["-startTab", "analyze"], AppTab.analyze as AppTab?),
            (["-startTab", "mix"], .mix),
            (["-startTab", "smartMixing"], .smartMixing),
            (["-startTab", "settings"], nil),
            (["-startTab"], nil),
            (["-coachingDemo"], nil),
            ([], nil),
        ]
    )
    func startTab(arguments: [String], expected: AppTab?) {
        #expect(DebugLaunchOptions.startTab(arguments) == expected)
    }

    @Test func smartMixingSheetFlag() {
        #expect(DebugLaunchOptions.opensSmartMixingSheet(["-coachingDemo", "-smartMixingSheet"]))
        #expect(!DebugLaunchOptions.opensSmartMixingSheet(["-coachingDemo"]))
    }

    @Test func sermonQuietFlag() {
        #expect(DebugLaunchOptions.forcesSermonQuiet(["-sermonQuiet"]))
        #expect(!DebugLaunchOptions.forcesSermonQuiet([]))
    }

    @Test func consoleArmedDemoNeedsALiveConsoleDemo() {
        #expect(DebugLaunchOptions.armsConsoleDemo(["-consoleDemo", "live", "-consoleArmedDemo"]))
        #expect(!DebugLaunchOptions.armsConsoleDemo(["-consoleArmedDemo"]))
        #expect(!DebugLaunchOptions.armsConsoleDemo(["-consoleDemo", "offline", "-consoleArmedDemo"]))
        #expect(!DebugLaunchOptions.armsConsoleDemo(["-consoleDemo", "live"]))
    }

    @Test func newProofFlagsNeverSkipTheMicPromptOnTheirOwn() {
        #expect(!DebugLaunchOptions.skipsMicPermissionPrompt(["-startTab", "mix", "-smartMixingSheet", "-sermonQuiet", "-consoleArmedDemo"]))
    }
}
