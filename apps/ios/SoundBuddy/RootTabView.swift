import SoundBuddyKit
import SwiftUI
#if canImport(UIKit)
import AVFAudio
import UIKit
#endif

struct RootTabView: View {
    let model: AnalyzeModel
    let keepAwake: KeepAwakeController
    let micInputs: MicInputController
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @State private var tab = RootTabView.initialTab
    @State private var smartMixingSelection = SmartMixingSelection()
    @State private var smartMixingSheetOpen = false
    @State private var smartMixingSheetDetent = PresentationDetent.medium
    @State private var railOpen = true
    @AppStorage(KeepAwakePolicy.defaultsKey) private var keepAwakeEnabled = KeepAwakePolicy.defaultValue
    @AppStorage(RTABallisticsMode.defaultsKey) private var rtaBallistics = RTABallisticsMode.defaultValue
    @AppStorage(SermonQuiet.defaultsKey, store: RootTabView.sermonQuietStore) private var sermonQuiet = SermonQuiet.defaultValue

    var body: some View {
        GeometryReader { proxy in
            let mixLayout = MixLayout(width: proxy.size.width, height: proxy.size.height)
            tabs(mixLayout: mixLayout)
        }
        .tint(Palette.accent)
        .preferredColorScheme(.dark)
        .sheet(isPresented: $smartMixingSheetOpen) {
            SmartMixingPanel(
                host: .sheet,
                model: model,
                selection: $smartMixingSelection,
                onClose: { smartMixingSheetOpen = false }
            )
            .presentationDetents([.medium, .large], selection: $smartMixingSheetDetent)
            .presentationCornerRadius(ThemeMetrics.sheetRadius)
            .presentationBackground(Palette.panel)
            .preferredColorScheme(.dark)
        }
        .task { await model.appear() }
        .onAppear {
            applyKeepAwake()
            #if DEBUG
            if DebugLaunchOptions.opensSmartMixingSheet(ProcessInfo.processInfo.arguments) {
                smartMixingSheetDetent = .large
                smartMixingSheetOpen = true
            }
            #endif
        }
        .onDisappear {
            model.disappear()
            keepAwake.release()
        }
        .onChange(of: keepAwakeEnabled) { _, _ in applyKeepAwake() }
        .onChange(of: rtaBallistics, initial: true) { _, mode in model.rtaBallistics = mode }
        .onChange(of: model.coaching.map(\.id)) { _, _ in smartMixingSelection.prune(keeping: model.coaching) }
        // No background audio mode in P0: release the mic when the app leaves
        // the foreground instead of letting the OS cut the engine, and pick it
        // back up on return. .inactive (permission alert, Control Center) is
        // deliberately ignored.
        .onChange(of: scenePhase) { _, phase in
            applyKeepAwake()
            switch phase {
            case .background: model.enterBackground()
            case .active: Task { await model.enterForeground() }
            default: break
            }
        }
        #if canImport(UIKit)
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willTerminateNotification)) { _ in
            model.terminate()
        }
        // Belt and braces: scenePhase also reports .inactive, but never leave
        // auto-lock disabled once the app starts to leave the foreground.
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in
            keepAwake.release()
        }
        // An external mic unplugged (or a new one plugged in) while
        // listening (#1601): fall back to the system default and keep going
        // on the new route instead of leaving a dead engine.
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.routeChangeNotification).receive(on: RunLoop.main)) { note in
            if micInputs.routeChanged(MicRouteChange(notification: note)) {
                Task { await model.restartListening() }
            }
        }
        #endif
    }

    private func tabs(mixLayout: MixLayout) -> some View {
        let triage = MixTriage(events: model.coaching, sermonQuiet: sermonQuiet)
        return TabView(selection: $tab) {
            AnalyzeView(
                model: model,
                micInputs: micInputs,
                onReviewFix: { reviewFix($0, mixLayout: mixLayout) },
                onShowMore: { present(SmartMixingPresentation.forShowMore) }
            )
            .modifier(TabChrome(tab: .analyze))

            MixView(
                model: model,
                triage: triage,
                layout: mixLayout,
                sermonQuiet: $sermonQuiet,
                railOpen: $railOpen,
                onReviewFix: { reviewFix($0, mixLayout: mixLayout) }
            ) {
                SmartMixingPanel(
                    host: .rail,
                    model: model,
                    selection: $smartMixingSelection,
                    onClose: { railOpen = false }
                )
            }
            .modifier(TabChrome(tab: .mix))
            .badge(triage.badgeCount)

            SmartMixingPanel(
                host: .tab,
                model: model,
                selection: $smartMixingSelection
            )
            .modifier(TabChrome(tab: .smartMixing))
        }
    }

    private func reviewFix(_ event: CoachingEvent, mixLayout: MixLayout) {
        smartMixingSelection.select(event.id)
        present(SmartMixingPresentation.forReviewFix(
            isRegularWidth: horizontalSizeClass == .regular,
            mixShowsRail: mixLayout.showsSmartMixingRail,
            from: tab
        ))
    }

    private func present(_ presentation: SmartMixingPresentation) {
        switch presentation {
        case .sheet: smartMixingSheetOpen = true
        case .rail: railOpen = true
        case .smartMixingTab: tab = .smartMixing
        }
    }

    private func applyKeepAwake() {
        keepAwake.apply(keepAwake: keepAwakeEnabled, isSceneActive: scenePhase == .active)
    }

    private static var initialTab: AppTab {
        #if DEBUG
        DebugLaunchOptions.startTab(ProcessInfo.processInfo.arguments) ?? AppTab.launchDefault
        #else
        AppTab.launchDefault
        #endif
    }

    private static let sermonQuietStore: UserDefaults = {
        #if DEBUG
        if DebugLaunchOptions.forcesSermonQuiet(ProcessInfo.processInfo.arguments),
           let demo = UserDefaults(suiteName: "sermonQuietDemo") {
            demo.set(true, forKey: SermonQuiet.defaultsKey)
            return demo
        }
        #endif
        return .standard
    }()
}

/// The one place the app target asks which device it is on. SoundBuddyKit has
/// no UIKit, so its copy and layout helpers take this as an `isPad` flag.
enum DeviceIdiom {
    static var isPad: Bool {
        #if canImport(UIKit)
        UIDevice.current.userInterfaceIdiom == .pad
        #else
        false
        #endif
    }
}

private struct TabChrome: ViewModifier {
    let tab: AppTab
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    /// TabView does not pass safe-area padding down to its tabs, so each
    /// tab's content takes the window-controls inset itself.
    private var windowControlsTopInset: CGFloat {
        // iPadOS 26 is the first version that draws window controls there.
        let hasWindowControls: Bool
        if #available(iOS 26, *) { hasWindowControls = true } else { hasWindowControls = false }
        return AnalyzeLayout.windowControlsTopInset(
            isPad: DeviceIdiom.isPad,
            isCompactWidth: horizontalSizeClass == .compact,
            hasWindowControls: hasWindowControls
        )
    }

    func body(content: Content) -> some View {
        content
            .safeAreaPadding(.top, windowControlsTopInset)
            .tabItem { Label(tab.title, systemImage: tab.symbolName) }
            .tag(tab)
            .toolbarBackground(Palette.panel, for: .tabBar)
            .toolbarBackground(.visible, for: .tabBar)
            .accessibilityIdentifier(tab.accessibilityIdentifier)
    }
}
