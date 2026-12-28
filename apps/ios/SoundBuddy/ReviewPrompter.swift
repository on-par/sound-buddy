import SoundBuddyKit
import StoreKit
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Apple's rating prompt, wired to `ReviewPromptGate` (SoundBuddyKit), which
/// owns every decision: three separate days of use, once per app version.
///
/// There are exactly two entry points. `recordUse()` only counts a day.
/// `settingsDismissed()` is the one place that can ask, and AnalyzeView calls
/// it from the Settings sheet's `onDismiss`, so the prompt can never appear
/// over a live Analyze, Mix or Smart Mixing surface on its own.
@MainActor
enum ReviewPrompter {
    private static let gate = ReviewPromptGate(
        storage: UserDefaultsReviewPromptStorage(defaults: .standard),
        version: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String
    )

    static func recordUse() {
        gate.recordUse()
    }

    static func settingsDismissed() {
        // Find the scene first: the gate marks this version as asked.
        guard let scene = foregroundScene(), mayAsk() else { return }
        AppStore.requestReview(in: scene)
    }

    private static func mayAsk() -> Bool {
        #if DEBUG
        // Simulator proofs: -forceReviewPrompt asks on every Settings close.
        if DebugLaunchOptions.forcesReviewPrompt(ProcessInfo.processInfo.arguments) { return true }
        #endif
        return gate.settingsDismissed()
    }

    private static func foregroundScene() -> UIWindowScene? {
        UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive }
    }
}

/// Counts today as a day of use each time the scene becomes active.
private struct ReviewPromptUsageTracking: ViewModifier {
    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        content.onChange(of: scenePhase, initial: true) { _, phase in
            if phase == .active { ReviewPrompter.recordUse() }
        }
    }
}

extension View {
    func tracksReviewPromptUsage() -> some View {
        modifier(ReviewPromptUsageTracking())
    }
}
