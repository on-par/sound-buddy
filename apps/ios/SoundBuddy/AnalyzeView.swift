import SoundBuddyKit
import SwiftUI
#if canImport(UIKit)
import AVFAudio
import UIKit
#endif

/// The P0 Analyze screen: a console-style RTA (with its dashed ideal-EQ
/// target and legend), the short coaching stack, the overall level readout
/// (an estimated dB, unit drawn tiny). No Start/Stop control; RootTabView
/// owns the listening lifecycle.
/// Pure rendering — every decision lives in AnalyzeModel (SoundBuddyKit),
/// which is where the tests are.
///
/// portrait: header + RTA + coaching; landscape: RTA-first with a coaching
/// peek (#1548). AnalyzeLayout (SoundBuddyKit) decides portrait vs landscape
/// and the peek state; this view only renders. Problem markers pulse on the
/// RTA in both layouts (#1554). Tapping the Target legend (or its pencil)
/// enters an in-place target-edit mode: an "Editing target" chip with
/// Cancel/Done takes the legend's place in the band under the RTA, and the RTA
/// stays on screen — no pushed view (#1558). The header / landscape strip
/// always keeps the listening indicator and the band keeps one height, so the
/// RTA never moves when editing starts or ends (#1565). While editing, a row
/// of preset pills (Flat / Music / Worship Classic / Worship Full Band) sits under the
/// legend band; tapping one seeds the draft from that bundled curve (#1560).
/// While editing, problem markers hide and the landscape coaching peek stays
/// closed, so neither overlay collides with the handles or the chip (#1562).
/// A small Speech/Music chip sits beside the legend in every layout (#1690):
/// it reflects AnalyzeModel's detected program mode, and — only while the
/// target is auto and not being edited — that mode also drives the auto
/// target itself (worship-room for music, speech-podcast for speech).
///
/// A gear button beside the level readout (end of the landscape strip) opens
/// the Settings sheet (#1591). Its keep-awake toggle (#1584): while on (the
/// default, persisted) and the scene is active, auto-lock is off; leaving the
/// foreground always restores it. KeepAwakePolicy decides. Its Microphone section (#1594) picks the
/// input and carries the honesty copy that used to be a header badge;
/// choosing an input restarts listening on the new route.
///
/// iPad (#1659): AnalyzeLayout also picks tallPortrait (regular-width
/// portrait — the RTA fills the height above the coaching cards instead of
/// the fixed 300 pt) and wide (iPad landscape — the RTA takes about 70% of
/// the width with the coaching cards inline in a trailing column, no peek).
/// Every layout keeps the same header / strip content, the target band under
/// the RTA and the edit rules above. iPhones and narrow Split View windows
/// stay on portrait / landscape, unchanged.
struct AnalyzeView: View {
    let model: AnalyzeModel
    let micInputs: MicInputController
    var onReviewFix: (CoachingEvent) -> Void = { _ in }
    var onShowMore: () -> Void = {}
    @State private var coachingPeekOpen = false
    @State private var settingsOpen = false
    @AppStorage(KeepAwakePolicy.defaultsKey) private var keepAwakeEnabled = KeepAwakePolicy.defaultValue
    @AppStorage(RTAViewMode.defaultsKey) private var rtaViewMode = RTAViewMode.defaultValue

    var body: some View {
        GeometryReader { proxy in
            let layout = AnalyzeLayout(width: proxy.size.width, height: proxy.size.height)
            content(for: layout, proxy: proxy)
                .onChange(of: layout) { _, _ in coachingPeekOpen = false }
                .onChange(of: model.isEditingTarget) { _, editing in
                    coachingPeekOpen = AnalyzeLayout.peekOpen(afterEditingChange: editing, wasOpen: coachingPeekOpen)
                }
        }
        .padding(Layout.screenPadding)
        .background(Palette.background.ignoresSafeArea())
        .preferredColorScheme(.dark)
        .tracksReviewPromptUsage()
        // The rating prompt's only trigger (see ReviewPrompter).
        .sheet(isPresented: $settingsOpen, onDismiss: { ReviewPrompter.settingsDismissed() }) {
            SettingsView(
                keepAwakeEnabled: $keepAwakeEnabled,
                micInputs: micInputs
            ) { id in
                micInputs.select(id)
                Task { await model.restartListening() }
            }
        }
        .onAppear {
            #if DEBUG
            // Simulator proofs (#1708): open Settings without a tap.
            if DebugLaunchOptions.opensSettings(ProcessInfo.processInfo.arguments) {
                settingsOpen = true
            }
            #endif
        }
    }

    @ViewBuilder
    private func content(for layout: AnalyzeLayout, proxy: GeometryProxy) -> some View {
        switch layout {
        case .portrait, .tallPortrait: portraitBody(layout: layout)
        case .landscape: landscapeBody(proxy: proxy)
        case .wide: wideBody(proxy: proxy)
        }
    }

    /// iPhone portrait (fixed-height RTA, slack below the cards) and iPad
    /// tall portrait (#1659: the RTA takes the slack, so there is no empty
    /// band under the cards).
    private func portraitBody(layout: AnalyzeLayout) -> some View {
        VStack(alignment: .leading, spacing: Layout.sectionSpacing) {
            header
                .fixedSize(horizontal: false, vertical: true)
            VStack(alignment: .leading, spacing: Layout.legendSpacing) {
                RTAView(
                    model: model,
                    heightRange: layout.rtaHeightRange,
                    showsProblemMarkers: layout.showsProblemMarkers(isEditingTarget: model.isEditingTarget)
                )
                if layout.targetControlsUnderRTA {
                    TargetControlsBand(model: model, metrics: layout.targetControlMetrics, onEdit: beginTargetEdit)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .layoutPriority(1)
            CoachingStackView(
                model: model,
                layout: layout,
                onReviewFix: onReviewFix,
                onShowMore: onShowMore
            )
            .fixedSize(horizontal: false, vertical: true)
            if !layout.rtaFillsHeight {
                Spacer(minLength: 0)
            }
            StatusMessageView(model: model)
        }
    }

    /// iPad landscape (#1659): the status strip on top, then the big RTA and
    /// its target band on the leading side and one trailing column: the Target
    /// tray, then the coaching cards (about 30% of the width). The column's
    /// width never depends on edit state, so the RTA does not move or resize
    /// when editing starts or ends.
    private func wideBody(proxy: GeometryProxy) -> some View {
        let layout = AnalyzeLayout.wide
        let coaching = ScrollView {
            CoachingStackView(model: model, layout: layout, onReviewFix: onReviewFix)
        }
        return VStack(spacing: Layout.landscapeSpacing) {
            landscapeStrip
            HStack(alignment: .top, spacing: Layout.wideColumnSpacing) {
                VStack(spacing: Layout.landscapeSpacing) {
                    RTAView(
                        model: model,
                        heightRange: layout.rtaHeightRange,
                        showsProblemMarkers: layout.showsProblemMarkers(isEditingTarget: model.isEditingTarget)
                    )
                    if layout.targetControlsUnderRTA {
                        TargetControlsBand(model: model, metrics: layout.targetControlMetrics, onEdit: beginTargetEdit)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                // Trailing column, top to bottom (#1745): the Target tray
                // (fixed height), then coaching (scrolls). Heights come from
                // AnalyzeLayout.wideTrailingColumnSplit, so nothing clips.
                GeometryReader { column in
                    let split = AnalyzeLayout.wideTrailingColumnSplit(
                        columnHeight: column.size.height,
                        spacing: Layout.landscapeSpacing
                    )
                    VStack(spacing: Layout.landscapeSpacing) {
                        if layout.showsTargetTray {
                            TargetTray(model: model, onEdit: beginTargetEdit)
                                .frame(height: split.tray)
                        }
                        coaching
                    }
                }
                .frame(width: AnalyzeLayout.wideCoachingColumnWidth(
                    containerWidth: proxy.size.width,
                    spacing: Layout.wideColumnSpacing
                ))
            }
            StatusMessageView(model: model)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func beginTargetEdit() {
        withAnimation(.snappy) { model.beginTargetEdit() }
    }

    private func landscapeBody(proxy: GeometryProxy) -> some View {
        let rta = RTAView(
            model: model,
            heightRange: AnalyzeLayout.landscape.rtaHeightRange,
            showsProblemMarkers: AnalyzeLayout.landscape.showsProblemMarkers(isEditingTarget: model.isEditingTarget)
        )
        return VStack(spacing: Layout.landscapeSpacing) {
            landscapeStrip
            rta
            if AnalyzeLayout.landscape.targetControlsUnderRTA {
                TargetControlsBand(model: model, metrics: AnalyzeLayout.landscape.targetControlMetrics, onEdit: beginTargetEdit)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            StatusMessageView(model: model)
            CoachingPeekHandle(model: model, isOpen: $coachingPeekOpen)
        }
        .overlay(alignment: .bottom) {
            if coachingPeekOpen {
                CoachingPeekPanel(
                    model: model,
                    isOpen: $coachingPeekOpen,
                    maxHeight: proxy.size.height * Layout.peekMaxHeightFraction,
                    onReviewFix: { event in
                        coachingPeekOpen = false
                        onReviewFix(event)
                    }
                )
            }
        }
    }

    private var landscapeStrip: some View {
        HStack(spacing: Layout.landscapeStripSpacing) {
            ListeningIndicator(state: model.state)
            Spacer()
            rtaModeSegment
            OverallLevelReadout(model: model, font: .headline.monospacedDigit())
            SettingsButton { settingsOpen = true }
        }
        .lineLimit(1)
    }

    /// Brand first: the Mac icon's mark and "Sound Buddy", with the Analyze
    /// section label and listening status beneath; the level readout and the
    /// settings gear stay on the right.
    private var header: some View {
        VStack(alignment: .leading, spacing: Layout.headerRowSpacing) {
            brandRow
            HStack(spacing: Layout.landscapeStripSpacing) {
                Spacer(minLength: 0)
                rtaModeSegment
            }
        }
    }

    private var rtaModeSegment: some View {
        SegmentedPills(
            options: RTAViewMode.allCases,
            selection: $rtaViewMode,
            title: \.label,
            identifier: { "analyze.rtaMode.\($0.rawValue)" }
        )
        .fixedSize()
        .disabled(model.isEditingTarget)
        .opacity(model.isEditingTarget ? Layout.peekDisabledOpacity : 1)
    }

    private var brandRow: some View {
        HStack(alignment: .center, spacing: Layout.brandSpacing) {
            Image("BrandMark")
                .resizable()
                .frame(width: Layout.brandMarkSize, height: Layout.brandMarkSize)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: Layout.headerSpacing) {
                Text("Sound Buddy")
                    .font(.title2.weight(.bold))
                    .lineLimit(1)
                    .minimumScaleFactor(Layout.titleMinScale)
                    .accessibilityAddTraits(.isHeader)
                HStack(spacing: Layout.indicatorSpacing) {
                    Text("Analyze")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(Palette.accent)
                    ListeningIndicator(state: model.state)
                }
            }
            Spacer(minLength: 0)
            VStack(alignment: .trailing, spacing: Layout.headerSpacing) {
                OverallLevelReadout(model: model, font: .title2.weight(.bold).monospacedDigit())
                SettingsButton { settingsOpen = true }
            }
        }
    }
}

/// The overall level readout: the estimated level large in `font`, with a
/// tiny "dB" beside it (omitted with the "—" dash). Shared by the portrait
/// header and the landscape status strip so the accessibility label stays
/// identical in both.
private struct OverallLevelReadout: View {
    let model: AnalyzeModel
    let font: Font

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Layout.levelUnitSpacing) {
            Text(model.overallLevelNumberText)
                .font(font)
            if model.overallDb != nil {
                Text(AnalyzeModel.overallLevelUnit)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(Palette.secondaryText)
            }
        }
        .foregroundStyle(model.overallDb == nil ? Palette.secondaryText : Color.primary)
        .lineLimit(1)
        .transaction { $0.animation = nil }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Overall level \(model.overallLevelText), \(AnalyzeModel.honestyCueInSentence(isPad: DeviceIdiom.isPad))")
    }
}

/// Gear chip beside the level readout that opens the Settings sheet (#1591).
/// Shared by the portrait header and the landscape status strip.
private struct SettingsButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "gearshape")
                .font(.caption.weight(.semibold))
                .padding(.horizontal, Layout.badgePaddingH)
                .padding(.vertical, Layout.badgePaddingV)
                .background(Palette.surface, in: Capsule())
                .foregroundStyle(Palette.secondaryText)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Settings")
        .accessibilityIdentifier("analyze.settings")
    }
}

/// The Settings sheet (#1591): the keep-awake preference (#1584) and the
/// microphone picker with the honesty copy (#1594). The keep-awake binding is
/// AnalyzeView's @AppStorage, so flipping it here re-applies keep-awake
/// through RootTabView's onChange. `onSelectMic` persists and routes the
/// choice (nil = system default) and restarts listening.
/// Settings > About (App Store guideline 5.1.1(i)): privacy, terms, support
/// and the informational Mac page open in Safari.
private struct AboutSection: View {
    static let scrollID = "settings.about"
    #if DEBUG
    static let debugScrollDelay = Duration.milliseconds(600)
    #endif

    var body: some View {
        Section {
            ForEach(AboutLinks.all) { link in
                Link(destination: link.url) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(link.title)
                            .foregroundStyle(Palette.primaryText)
                        if link.kind == .mac {
                            Text(AboutCopy.macDetail)
                                .font(.footnote)
                                .foregroundStyle(Palette.secondaryText)
                        }
                    }
                }
                .accessibilityIdentifier(link.accessibilityIdentifier)
            }
            LabeledContent(
                AboutCopy.versionTitle,
                value: AboutVersion.label(infoDictionary: Bundle.main.infoDictionary)
            )
            .accessibilityIdentifier("settings.about.version")
        } header: {
            Text(AboutCopy.sectionTitle)
        }
        .listRowBackground(Palette.surface)
    }
}

private struct SettingsView: View {
    @Binding var keepAwakeEnabled: Bool
    let micInputs: MicInputController
    let onSelectMic: (String?) -> Void
    @Environment(\.dismiss) private var dismiss
    /// RTA display choices (#1707), read directly by RTAView and AnalyzeView.
    @AppStorage(RTAViewMode.defaultsKey) private var rtaViewMode = RTAViewMode.defaultValue
    @AppStorage(RTABallisticsMode.defaultsKey) private var rtaBallistics = RTABallisticsMode.defaultValue

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
            Form {
                Section {
                    Picker("View", selection: $rtaViewMode) {
                        ForEach(RTAViewMode.allCases, id: \.self) { mode in
                            Text(mode.label).tag(mode)
                        }
                    }
                    .pickerStyle(.segmented)
                    .accessibilityIdentifier("settings.rta.view")
                    Picker("Smoothing", selection: $rtaBallistics) {
                        ForEach(RTABallisticsMode.allCases, id: \.self) { mode in
                            Text(mode.label).tag(mode)
                        }
                    }
                    .pickerStyle(.segmented)
                    .accessibilityIdentifier("settings.rta.smoothing")
                } header: {
                    Text("Analyzer")
                } footer: {
                    Text("Absolute (default) shows dBFS from −96 to 0 with the dashed target line, the same view as target editing. Relative shows each band above or below the target, ±15 dB; target editing still uses Absolute.")
                }
                .listRowBackground(Palette.surface)

                Section {
                    Toggle(KeepAwakePolicy.accessibilityLabel, isOn: $keepAwakeEnabled)
                        .tint(Palette.accent)
                        .accessibilityLabel(KeepAwakePolicy.accessibilityLabel)
                        .accessibilityValue(KeepAwakePolicy.accessibilityValue(keepAwake: keepAwakeEnabled))
                        .accessibilityIdentifier("settings.keepAwake")
                } footer: {
                    Text("Stops the screen from locking while Sound Buddy is open. Auto-lock always returns when you leave the app.")
                }
                .listRowBackground(Palette.surface)

                Section {
                    LabeledContent("In use", value: micInputs.activeName)
                        .accessibilityIdentifier("settings.mic.active")
                    MicInputRow(name: MicInputPolicy.systemDefaultName, id: nil, isSelected: micInputs.preferredID == nil, onSelect: onSelectMic)
                    ForEach(micInputs.options) { option in
                        MicInputRow(name: option.name, id: option.id, isSelected: micInputs.preferredID == option.id, onSelect: onSelectMic)
                    }
                } header: {
                    Text(MicInputPolicy.sectionTitle)
                } footer: {
                    Text(MicInputPolicy.honestyFootnote)
                        .accessibilityIdentifier("settings.mic.honesty")
                }
                .listRowBackground(Palette.surface)

                MicPathSection(diagnostics: micInputs.diagnostics)

                FeedbackSection()
                AboutSection()
                    .id(AboutSection.scrollID)
            }
            #if DEBUG
            .task {
                // Simulator proofs: -settingsAbout lands on About without a
                // tap, once the Form has laid out its rows.
                guard DebugLaunchOptions.scrollsSettingsToAbout(ProcessInfo.processInfo.arguments) else { return }
                try? await Task.sleep(for: AboutSection.debugScrollDelay)
                proxy.scrollTo(AboutSection.scrollID, anchor: .top)
            }
            #endif
            }
            .scrollContentBackground(.hidden)
            .background(Palette.background.ignoresSafeArea())
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .foregroundStyle(Palette.accent)
                        .accessibilityIdentifier("settings.done")
                }
            }
        }
        .preferredColorScheme(.dark)
        .onAppear {
            micInputs.refresh()
        }
        #if canImport(UIKit)
        // A mic plugged in or pulled while the sheet is up.
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.routeChangeNotification).receive(on: RunLoop.main)) { _ in
            micInputs.refresh()
        }
        #endif
    }
}

/// One microphone choice in Settings: the name with a checkmark when chosen.
private struct MicInputRow: View {
    let name: String
    /// nil is the system-default row.
    let id: String?
    let isSelected: Bool
    let onSelect: (String?) -> Void

    var body: some View {
        Button { onSelect(id) } label: {
            HStack {
                Text(name)
                    .foregroundStyle(Color.primary)
                Spacer()
                if isSelected {
                    Image(systemName: "checkmark")
                        .foregroundStyle(Palette.accent)
                }
            }
        }
        .accessibilityLabel(MicInputPolicy.accessibilityLabel(name: name, isSelected: isSelected))
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier(MicInputPolicy.accessibilityIdentifier(for: id))
    }
}

// MARK: - Coaching peek (landscape)

/// The thin bottom bar that opens/closes the landscape coaching peek: tap or
/// swipe up to open, tap or swipe down to close.
private struct CoachingPeekHandle: View {
    let model: AnalyzeModel
    @Binding var isOpen: Bool

    var body: some View {
        let enabled = AnalyzeLayout.coachingPeekEnabled(isEditingTarget: model.isEditingTarget)
        HStack(spacing: Layout.landscapeStripSpacing) {
            Text(AnalyzeLayout.coachingPeekLabel(count: model.coaching.count))
                .font(.footnote.weight(.semibold))
            Image(systemName: isOpen ? "chevron.down" : "chevron.up")
                .font(.footnote.weight(.semibold))
        }
        .frame(maxWidth: .infinity)
        .frame(height: Layout.peekHandleHeight)
        .background(Palette.surface, in: Capsule())
        .foregroundStyle(Palette.secondaryText)
        .contentShape(Rectangle())
        .onTapGesture { withAnimation(.snappy) { isOpen.toggle() } }
        .gesture(
            DragGesture(minimumDistance: Layout.peekDragMinDistance)
                .onEnded { value in
                    withAnimation(.snappy) {
                        isOpen = AnalyzeLayout.peekOpen(afterDrag: value.translation.height, wasOpen: isOpen)
                    }
                }
        )
        .opacity(enabled ? 1 : Layout.peekDisabledOpacity)
        .allowsHitTesting(enabled)
        .disabled(!enabled)
        .accessibilityAddTraits(.isButton)
        .accessibilityLabel("Coaching")
        .accessibilityValue("\(model.coaching.count) hints")
        .accessibilityHint(
            enabled
                ? (isOpen ? "Hides the coaching cards" : "Shows the coaching cards")
                : "Unavailable while editing the target"
        )
    }
}

/// The landscape coaching overlay: the same CoachingStackView cards as
/// portrait, scrollable so they fit on a short landscape phone, closed by
/// the same handle repeated at the panel's bottom.
private struct CoachingPeekPanel: View {
    let model: AnalyzeModel
    @Binding var isOpen: Bool
    let maxHeight: CGFloat
    var onReviewFix: ((CoachingEvent) -> Void)? = nil

    var body: some View {
        VStack(spacing: Layout.landscapeSpacing) {
            ScrollView {
                CoachingStackView(
                    model: model,
                    layout: .landscape,
                    onReviewFix: onReviewFix
                )
            }
            .frame(maxHeight: maxHeight)
            CoachingPeekHandle(model: model, isOpen: $isOpen)
        }
        .padding(Layout.cardPadding)
        .background(Palette.surface, in: RoundedRectangle(cornerRadius: Layout.cornerRadius))
    }
}

/// Small status line beside the Analyze label — the only listening chrome.
private struct ListeningIndicator: View {
    let state: AnalyzeModel.State

    var body: some View {
        HStack(spacing: Layout.indicatorSpacing) {
            Circle()
                .fill(state == .live ? Palette.live : Palette.secondaryText)
                .frame(width: Layout.indicatorDot, height: Layout.indicatorDot)
            Text(text)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Palette.secondaryText)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("analyze.listening")
    }

    private var text: String {
        switch state {
        case .live: "Listening"
        case .requestingPermission: "Starting microphone…"
        case .micPreamble: "Microphone off"
        case .idle: "Paused"
        case .micDenied: "Microphone off"
        case .failed: "Microphone unavailable"
        }
    }
}

// MARK: - Target legend

/// The band directly under the RTA: the Target legend when idle, the
/// "Editing target" chip while `model.isEditingTarget`, plus a row of preset
/// pills (#1560) that only that chip row needs. Every row stays laid out
/// (only the inactive ones are hidden), so the band is always the same total
/// height and nothing around it shifts on toggle (#1565). Sizes come from
/// `TargetControlMetrics` (#1744): on iPad every control is at least 44 pt
/// tall and the text is one step larger; iPhone keeps its compact sizes.
private struct TargetControlsBand: View {
    let model: AnalyzeModel
    let metrics: TargetControlMetrics
    let onEdit: () -> Void
    @AppStorage(RTAViewMode.defaultsKey) private var requestedMode = RTAViewMode.defaultValue

    var body: some View {
        ViewThatFits(in: .horizontal) {
            band(.oneRow)
            band(.roomBelow)
            band(.roomAndModeBelow)
        }
    }

    private enum Arrangement {
        case oneRow
        case roomBelow
        case roomAndModeBelow
    }

    private func band(_ arrangement: Arrangement) -> some View {
        let editing = model.isEditingTarget
        let showsRoom = AnalyzeLayout.showsRoomLegend(isEditingTarget: editing, requestedMode: requestedMode)
        return VStack(alignment: .leading, spacing: Layout.legendSpacing) {
            HStack(spacing: Layout.legendSwatchGap) {
                ZStack(alignment: .leading) {
                    TargetLegend(text: model.targetLegendText, metrics: metrics, onEdit: onEdit)
                        .opacity(editing ? 0 : 1)
                        .allowsHitTesting(!editing)
                        .accessibilityHidden(editing)
                    TargetEditChip(model: model, metrics: metrics)
                        .opacity(editing ? 1 : 0)
                        .allowsHitTesting(editing)
                        .accessibilityHidden(!editing)
                }
                .frame(minHeight: metrics.rowMinHeight)
                Spacer(minLength: Layout.legendSwatchGap)
                if arrangement == .oneRow {
                    RoomLegend(metrics: metrics, isVisible: showsRoom)
                }
                if arrangement != .roomAndModeBelow {
                    ProgramModeChip(model: model, metrics: metrics)
                }
            }
            HStack(spacing: Layout.legendSwatchGap) {
                ZStack(alignment: .leading) {
                    TargetPresetStrip(model: model, metrics: metrics)
                        .frame(minWidth: 0, idealWidth: 0, maxWidth: .infinity)
                        .opacity(editing ? 1 : 0)
                        .allowsHitTesting(editing)
                        .accessibilityHidden(!editing)
                    if arrangement != .oneRow {
                        RoomLegend(metrics: metrics, isVisible: showsRoom)
                    }
                }
                if arrangement == .roomAndModeBelow {
                    ProgramModeChip(model: model, metrics: metrics)
                }
            }
        }
    }
}

private struct RoomLegend: View {
    let metrics: TargetControlMetrics
    let isVisible: Bool

    var body: some View {
        HStack(spacing: Layout.legendSwatchGap) {
            Capsule()
                .fill(RTAPalette.room)
                .frame(width: metrics.swatchWidth, height: Layout.roomSwatchHeight)
            Text("Room")
                .font(metrics.font.weight(.semibold))
                .foregroundStyle(Palette.secondaryText)
        }
        .fixedSize()
        .opacity(isVisible ? 1 : 0)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Room, gold line, the measured bar tops")
        .accessibilityHidden(!isVisible)
        .accessibilityIdentifier("analyze.roomLegend")
    }
}

private extension TargetControlMetrics {
    /// The Dynamic Type font for this text step.
    var font: Font {
        switch textStep {
        case .caption: .caption
        case .subheadline: .subheadline
        }
    }
}

/// The detected Speech/Music chip beside the target legend (#1690). Visible
/// (and laid out, so nothing shifts when it fades) only while live; same
/// font as the legend so the band's height never changes (#1565).
private struct ProgramModeChip: View {
    let model: AnalyzeModel
    let metrics: TargetControlMetrics

    var body: some View {
        Text(model.programModeChipText)
            .font(metrics.font.weight(.semibold))
            .foregroundStyle(Palette.secondaryText)
            .padding(.horizontal, Layout.badgePaddingH)
            .padding(.vertical, Layout.badgePaddingV)
            .background(Palette.surface, in: Capsule())
            .opacity(model.showsProgramModeChip ? 1 : 0)
            .accessibilityLabel(model.programModeAccessibilityLabel)
            .accessibilityIdentifier("analyze.programModeChip")
    }
}

/// A short dashed swatch plus "Target · <label> (auto)", under the RTA, and
/// a pencil. Tapping the row or the pencil enters in-place target-edit mode
/// (#1558). On iPad the pencil is its own 44 pt capsule button (#1744); on
/// iPhone it stays a bare glyph whose tappable shape reaches past its frame
/// to 44 pt without taking layout space.
private struct TargetLegend: View {
    let text: String
    let metrics: TargetControlMetrics
    let onEdit: () -> Void

    var body: some View {
        HStack(spacing: Layout.legendSwatchGap) {
            Button(action: onEdit) {
                HStack(spacing: Layout.legendSwatchGap) {
                    Path { path in
                        let midY = metrics.swatchHeight / 2
                        path.move(to: CGPoint(x: 0, y: midY))
                        path.addLine(to: CGPoint(x: metrics.swatchWidth, y: midY))
                    }
                    .stroke(Palette.target, style: StrokeStyle(lineWidth: Layout.legendSwatchLineWidth, dash: Layout.legendSwatchDash))
                    .frame(width: metrics.swatchWidth, height: metrics.swatchHeight)
                    Text(text)
                        .font(metrics.font.weight(.semibold))
                        .foregroundStyle(Palette.secondaryText)
                }
                .frame(minHeight: metrics.minHitSize)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityLabel(text)
            .accessibilityHint("Edits the target curve")
            .accessibilityIdentifier("analyze.targetLegend")
            pencil
        }
    }

    @ViewBuilder private var pencil: some View {
        let button = Button(action: onEdit) {
            Image(systemName: "pencil")
                .font(metrics.pencilIsBordered ? metrics.font.weight(.semibold) : metrics.font)
                .foregroundStyle(metrics.pencilIsBordered ? Palette.target : Palette.secondaryText)
                .frame(minWidth: metrics.pencilButtonSize, minHeight: metrics.pencilButtonSize)
                .background {
                    if metrics.pencilIsBordered {
                        Capsule()
                            .fill(Palette.surface)
                            .overlay(Capsule().strokeBorder(Palette.target.opacity(Layout.pencilBorderOpacity), lineWidth: Layout.pencilBorderWidth))
                    }
                }
                .contentShape(Rectangle().inset(by: -metrics.hitOutset))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Edit target")
        .accessibilityHint("Edits the target curve")
        .accessibilityIdentifier("analyze.targetLegend.edit")
        button
    }
}

/// The "Editing target" chip (Cancel / Done) shown in place of the legend,
/// under the RTA, while `model.isEditingTarget` (#1558, #1565). On iPad
/// Cancel and Done are 44 pt tall (#1744).
private struct TargetEditChip: View {
    let model: AnalyzeModel
    let metrics: TargetControlMetrics

    var body: some View {
        HStack(spacing: Layout.editChipSpacing) {
            Label(TargetCurveEditor.chipTitle, systemImage: "pencil")
                .font(metrics.font.weight(.semibold))
                .foregroundStyle(Palette.target)
            Button("Cancel") {
                withAnimation(.snappy) { model.cancelTargetEdit() }
            }
            .font(metrics.font.weight(.semibold))
            .foregroundStyle(Palette.secondaryText)
            .frame(minWidth: metrics.minHitSize, minHeight: metrics.editButtonMinHeight)
            .contentShape(Rectangle())
            .accessibilityIdentifier("analyze.targetEditChip.cancel")
            Button("Done") {
                withAnimation(.snappy) { model.commitTargetEdit() }
            }
            .font(metrics.font.weight(.semibold))
            .foregroundStyle(Palette.accent)
            .frame(minWidth: metrics.minHitSize, minHeight: metrics.editButtonMinHeight)
            .contentShape(Rectangle())
            .accessibilityIdentifier("analyze.targetEditChip.done")
        }
        .padding(.horizontal, Layout.editChipPaddingH)
        .padding(.vertical, metrics.editChipVerticalPadding)
        .background(Palette.surface, in: Capsule())
        .accessibilityIdentifier("analyze.targetEditChip")
    }
}

/// One-tap starting points for the target-curve draft while editing
/// (#1560): tapping a pill replaces the draft with that bundled curve,
/// discarding unsaved handle drags. On a narrow iPhone the row scrolls, and
/// it brings the selected pill fully into view on appear and on every
/// change, so the active curve is never the one cut off at the edge (#1742).
private struct TargetPresetStrip: View {
    let model: AnalyzeModel
    let metrics: TargetControlMetrics

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: Layout.presetPillSpacing) {
                    ForEach(TargetCurvePreset.all) { preset in
                        TargetPresetPill(preset: preset, model: model, metrics: metrics)
                            .id(preset.id)
                    }
                }
            }
            .onAppear { reveal(model.activeTargetPresetId, with: proxy) }
            .onChange(of: model.activeTargetPresetId) { _, id in
                withAnimation(.snappy) { reveal(id, with: proxy) }
            }
        }
        .accessibilityIdentifier("analyze.targetPresets")
    }

    private func reveal(_ id: String?, with proxy: ScrollViewProxy) {
        guard let id else { return }
        proxy.scrollTo(id, anchor: .center)
    }
}

private struct TargetPresetPill: View {
    let preset: TargetCurvePreset
    let model: AnalyzeModel
    let metrics: TargetControlMetrics

    var body: some View {
        let selected = model.activeTargetPresetId == preset.id
        Button(preset.title) {
            withAnimation(.snappy) { _ = model.selectTargetPreset(preset) }
        }
        .font(metrics.font.weight(.semibold))
        .lineLimit(1)
        .padding(.horizontal, Layout.presetPillPaddingH)
        .padding(.vertical, metrics.pillVerticalPadding)
        .frame(minHeight: metrics.pillMinHeight)
        .foregroundStyle(selected ? Palette.background : Palette.secondaryText)
        .background(selected ? Palette.accent : Palette.surface, in: Capsule())
        .contentShape(Capsule())
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("analyze.targetPreset.\(preset.id)")
    }
}

// MARK: - Target tray (iPad landscape, #1745)

/// A compact card at the top of the wide layout's trailing column for
/// picking and editing the target curve on the right-hand side. Two rows:
/// the current target (with an "auto" badge) and **Edit curve**, then the
/// picker. Picking applies the curve
/// directly (no edit mode); **Auto** returns to the program-mode target.
/// Every control is at least 44 pt. Disabled while editing: the band under
/// the RTA owns the edit (Cancel / Done).
private struct TargetTray: View {
    let model: AnalyzeModel
    let onEdit: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: AnalyzeLayout.wideTargetTrayRowSpacing) {
            HStack(spacing: Layout.legendSwatchGap) {
                name
                Spacer(minLength: Layout.legendSwatchGap)
                editButton
            }
            picker
            // Slot for Duplicate / Rename / Delete, filled by the
            // manage-targets issue.
        }
        .padding(.horizontal, Layout.cardPadding)
        .padding(.vertical, AnalyzeLayout.wideTargetTrayPadding)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Palette.surface, in: RoundedRectangle(cornerRadius: Layout.cornerRadius))
        .disabled(model.isEditingTarget)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("analyze.targetTray")
    }

    private var name: some View {
        HStack(spacing: Layout.legendSwatchGap) {
            Text(model.target.label)
                .font(.headline)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            if model.targetIsAuto {
                Text("auto")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Palette.secondaryText)
                    .padding(.horizontal, Layout.badgePaddingH)
                    .padding(.vertical, Layout.badgePaddingV)
                    .background(Palette.background, in: Capsule())
            }
        }
        .frame(minHeight: TargetControlMetrics.minimumHitTarget)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(model.targetLegendText)
        .accessibilityIdentifier("analyze.targetTray.name")
    }

    private var editButton: some View {
        Button(action: onEdit) {
            Label("Edit curve", systemImage: "pencil")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Palette.target)
                .padding(.horizontal, Layout.trayButtonPaddingH)
                .frame(minWidth: TargetControlMetrics.minimumHitTarget, minHeight: TargetControlMetrics.minimumHitTarget)
                .background(Capsule().strokeBorder(Palette.target.opacity(Layout.pencilBorderOpacity), lineWidth: Layout.pencilBorderWidth))
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityHint("Edits the target curve")
        .accessibilityIdentifier("analyze.targetTray.edit")
    }

    private var picker: some View {
        let selected = model.selectedTargetTrayId
        let options = model.targetTrayOptions
        let current = options.first(where: { $0.id == selected })?.title ?? model.target.label
        return Menu {
            ForEach(options) { option in
                Button {
                    withAnimation(.snappy) { select(option) }
                } label: {
                    if option.id == selected {
                        Label(option.title, systemImage: "checkmark")
                    } else {
                        Text(option.title)
                    }
                }
                .accessibilityIdentifier("analyze.targetTray.option.\(option.id)")
            }
        } label: {
            HStack(spacing: Layout.legendSwatchGap) {
                Text(current)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(1)
                Image(systemName: "chevron.up.chevron.down")
                    .font(.caption.weight(.semibold))
            }
            .foregroundStyle(Palette.secondaryText)
            .padding(.horizontal, Layout.trayButtonPaddingH)
            .frame(minHeight: TargetControlMetrics.minimumHitTarget)
            .background(Palette.background, in: Capsule())
            .contentShape(Capsule())
        }
        .accessibilityLabel("Target curve")
        .accessibilityValue(current)
        .accessibilityIdentifier("analyze.targetTray.picker")
    }

    private func select(_ option: AnalyzeModel.TargetTrayOption) {
        if option.id == AnalyzeModel.autoTargetTrayId {
            model.selectAutoTarget()
        } else {
            model.selectTarget(id: option.id)
        }
    }
}

// MARK: - Coaching

/// The short coaching stack: up to `layout.inlineCoachingCardLimit` cards
/// (the rest become the "+N more" count from `AnalyzeLayout`), then the
/// placeholder/filler slots so the stack height stays steady. Cards
/// are identified by `CoachingEvent.id` (#1700) and the model keeps their
/// order across refreshes, so a visible tip never moves or is recreated; only
/// its numbers update in place. Nothing here animates — the model refreshes
/// the stack about once a second, and an implicit animation over changing
/// text cross-fades old and new copies into ghosted, double-drawn text.
struct CoachingStackView: View {
    let model: AnalyzeModel
    let layout: AnalyzeLayout
    var onReviewFix: ((CoachingEvent) -> Void)? = nil
    var onShowMore: (() -> Void)? = nil

    var body: some View {
        let limit = layout.inlineCoachingCardLimit
        let shown = Array(model.coaching.prefix(limit))
        let overflow = layout.coachingOverflowCount(cardCount: model.coaching.count)
        VStack(alignment: .leading, spacing: Layout.cardSpacing) {
            HStack {
                Text("Coaching")
                    .font(.headline)
                Spacer(minLength: 0)
                if overflow > 0, let onShowMore {
                    Button(AnalyzeLayout.showMoreLabel(count: overflow), action: onShowMore)
                        .font(.footnote.weight(.bold))
                        .foregroundStyle(Palette.goldText)
                        .frame(minWidth: ThemeMetrics.minimumHitTarget, minHeight: ThemeMetrics.minimumHitTarget)
                        .contentShape(Rectangle())
                        .accessibilityIdentifier("coaching.showMore")
                }
            }
            ForEach(shown) { event in
                CoachingCard(event: event, onReviewFix: onReviewFix)
            }
            ForEach(shown.count..<max(shown.count, limit), id: \.self) { slot in
                if slot == 0 {
                    CoachingPlaceholder(text: model.coachingPlaceholder, isCalm: model.isMixOnTarget)
                } else {
                    // Keeps the stack's height steady as hints come and go.
                    Color.clear
                        .frame(height: Layout.coachingSlotMinHeight)
                        .accessibilityHidden(true)
                }
            }
        }
        .transaction { $0.animation = nil }
    }
}

/// The empty-stack slot. In the calm 'Mix is on target' state (#1699,
/// #1715) it gets a checkmark and primary text, so "nothing to fix" reads as
/// a result rather than as a waiting message.
private struct CoachingPlaceholder: View {
    let text: String
    var isCalm = false

    var body: some View {
        HStack(alignment: .center, spacing: Layout.cardSpacing) {
            if isCalm {
                Image(systemName: "checkmark.circle.fill")
                    .foregroundStyle(Palette.accent)
                    .accessibilityHidden(true)
            }
            Text(text)
                .font(isCalm ? .subheadline.weight(.semibold) : .subheadline)
                .foregroundStyle(isCalm ? Color.primary : Palette.secondaryText)
        }
        .frame(maxWidth: .infinity, minHeight: Layout.coachingSlotMinHeight, alignment: .leading)
        .padding(.horizontal, Layout.cardPadding)
        .background(Palette.surface, in: RoundedRectangle(cornerRadius: Layout.cornerRadius))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(isCalm ? "coaching.onTarget" : "coaching.placeholder")
    }
}

private struct CoachingCard: View {
    let event: CoachingEvent
    var onReviewFix: ((CoachingEvent) -> Void)? = nil

    var body: some View {
        HStack(alignment: .center, spacing: Layout.cardSpacing) {
            Image(systemName: icon)
                .foregroundStyle(Palette.accent)
            VStack(alignment: .leading, spacing: Layout.cardSpacing) {
                Text(event.message)
                    .font(.subheadline)
                    .lineLimit(Layout.coachingMaxLines)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let onReviewFix, SmartMixingPresentation.offersReviewFix(for: event) {
                    Button { onReviewFix(event) } label: {
                        Label(MixCopy.reviewFix, systemImage: "sparkles")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Palette.onAccent)
                            .padding(.horizontal, Layout.cardPadding)
                            .frame(minHeight: ThemeMetrics.minimumHitTarget)
                            .background(Palette.accent, in: RoundedRectangle(cornerRadius: ThemeMetrics.tileRadius))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("coaching.reviewFix")
                }
            }
        }
        .frame(minHeight: Layout.coachingSlotMinHeight)
        .padding(.vertical, onReviewFix != nil && SmartMixingPresentation.offersReviewFix(for: event) ? Layout.cardSpacing : 0)
        .padding(.horizontal, Layout.cardPadding)
        .background(Palette.surface, in: RoundedRectangle(cornerRadius: Layout.cornerRadius))
        .accessibilityElement(children: .contain)
    }

    private var icon: String {
        switch event.severity {
        case .warning: "exclamationmark.triangle.fill"
        case .suggestion: "slider.vertical.3"
        case .info: "info.circle"
        }
    }
}

// MARK: - Status

/// The first-run mic preamble, mic-denied and start-failure messages, each
/// with the next step.
private struct StatusMessageView: View {
    let model: AnalyzeModel

    var body: some View {
        switch model.state {
        case .micPreamble:
            // One explanation and one button that leads to the system prompt;
            // no skip (Apple: a pre-prompt must lead to the system prompt).
            VStack(alignment: .leading, spacing: Layout.cardSpacing) {
                Text(AnalyzeModel.micPreambleMessage)
                    .font(.subheadline)
                    .foregroundStyle(Palette.primaryText)
                    .fixedSize(horizontal: false, vertical: true)
                Button {
                    Task { await model.continueFromMicPreamble() }
                } label: {
                    Text(AnalyzeModel.micPreambleContinue)
                        .font(.headline)
                        .foregroundStyle(Palette.onAccent)
                        .frame(maxWidth: .infinity, minHeight: ThemeMetrics.minimumHitTarget)
                        .background(Palette.accent, in: RoundedRectangle(cornerRadius: Layout.cornerRadius))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("analyze.micPreamble.continue")
            }
            .accessibilityIdentifier("analyze.micPreamble")
        case .micDenied:
            VStack(alignment: .leading, spacing: Layout.cardSpacing) {
                Text("Microphone access is off. Turn it on in Settings > Sound Buddy to analyze the room.")
                    .font(.subheadline)
                    .fixedSize(horizontal: false, vertical: true)
                #if canImport(UIKit)
                Button("Open Settings") {
                    if let url = URL(string: UIApplication.openSettingsURLString) {
                        UIApplication.shared.open(url)
                    }
                }
                #endif
            }
        case .failed(let message):
            VStack(alignment: .leading, spacing: Layout.cardSpacing) {
                Text(message)
                    .font(.subheadline)
                    .foregroundStyle(Palette.error)
                Button("Try again") {
                    Task { await model.retry() }
                }
            }
        case .idle, .requestingPermission, .live:
            EmptyView()
        }
    }
}

// MARK: - Style

private enum Layout {
    static let screenPadding: CGFloat = 20
    static let sectionSpacing: CGFloat = 20
    static let headerSpacing: CGFloat = 2
    static let headerRowSpacing: CGFloat = 8
    static let brandSpacing: CGFloat = 10
    /// Matches BRAND_MARK_POINTS in scripts/make_ios_icons.py.
    static let brandMarkSize: CGFloat = 36
    /// Lets "Sound Buddy" shrink rather than wrap beside the readout on narrow phones.
    static let titleMinScale: CGFloat = 0.8
    /// Gap between the hero number and its tiny "dB" unit.
    static let levelUnitSpacing: CGFloat = 2
    static let cardSpacing: CGFloat = 10
    static let cardPadding: CGFloat = 14
    static let cornerRadius: CGFloat = 12
    static let badgePaddingH: CGFloat = 10
    static let badgePaddingV: CGFloat = 5
    static let indicatorSpacing: CGFloat = 6
    static let indicatorDot: CGFloat = 8
    /// Fits a two-line coaching hint with padding, so cards keep one height.
    static let coachingSlotMinHeight: CGFloat = 64
    static let coachingMaxLines = 3
    static let legendSpacing: CGFloat = 6
    static let legendSwatchGap: CGFloat = 6
    static let legendSwatchLineWidth: CGFloat = 1.5
    static let legendSwatchDash: [CGFloat] = [3, 2]
    static let roomSwatchHeight: CGFloat = 2.4
    static let editChipSpacing: CGFloat = 10
    static let editChipPaddingH: CGFloat = 10
    static let presetPillSpacing: CGFloat = 8
    static let presetPillPaddingH: CGFloat = 10
    static let pencilBorderOpacity: CGFloat = 0.5
    static let pencilBorderWidth: CGFloat = 1
    static let trayButtonPaddingH: CGFloat = 12
    static let landscapeSpacing: CGFloat = 8
    static let peekHandleHeight: CGFloat = 28
    static let peekDragMinDistance: CGFloat = 8
    static let peekMaxHeightFraction: CGFloat = 0.6
    /// Dims the coaching peek handle while target-edit mode disables it (#1562).
    static let peekDisabledOpacity: Double = 0.4
    static let landscapeStripSpacing: CGFloat = 12
    /// Gap between the wide layout's RTA column and its coaching column (#1659).
    static let wideColumnSpacing: CGFloat = 16
}

/// The raw-mic-path readout (#1708): what the running capture actually got
/// from the audio session and input node, so a processed path (voice
/// processing, AGC, a non-measurement mode) can never hide.
private struct MicPathSection: View {
    let diagnostics: MicSessionDiagnostics?

    var body: some View {
        Section {
            if let diagnostics {
                Label {
                    Text(diagnostics.statusLine)
                } icon: {
                    Image(systemName: diagnostics.isRawMeasurement ? "checkmark.seal" : "exclamationmark.triangle")
                        .foregroundStyle(diagnostics.isRawMeasurement ? Palette.accent : Color.orange)
                }
                .accessibilityIdentifier("settings.mic.diagnostics")
                ForEach(diagnostics.details, id: \.label) { detail in
                    LabeledContent(detail.label, value: detail.value)
                        .font(.footnote)
                }
            } else {
                Text("Mic: not listening")
                    .foregroundStyle(Palette.secondaryText)
                    .accessibilityIdentifier("settings.mic.diagnostics")
            }
        } header: {
            Text("Mic path")
        } footer: {
            Text("Raw measurement means Measurement mode with voice processing and AGC off. Built-in mics are uncalibrated, so levels stay estimates.")
        }
        .listRowBackground(Palette.surface)
    }
}
