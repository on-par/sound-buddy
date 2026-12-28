import SoundBuddyKit
import SwiftUI

struct SmartMixingPanel: View {
    enum Host {
        case tab
        case sheet
        case rail
    }

    let host: Host
    let model: AnalyzeModel
    @Binding var selection: SmartMixingSelection
    var onClose: (() -> Void)? = nil

    private var smartMixing: SmartMixingModel {
        SmartMixingModel(
            events: model.coaching,
            selectedID: selection.selectedID,
            dismissedIDs: selection.dismissedIDs
        )
    }

    var body: some View {
        let smartMixing = self.smartMixing
        ScrollView {
            VStack(alignment: .leading, spacing: Layout.sectionSpacing) {
                header
                badges
                if let event = smartMixing.selected, let move = smartMixing.move, let diagnosis = smartMixing.diagnosis {
                    diagnosisCard(diagnosis)
                    moveCard(event: event, move: move)
                    if let next = smartMixing.next {
                        nextRow(next)
                    }
                } else {
                    emptyCard
                }
            }
            .padding(host == .tab ? Layout.tabPadding : Layout.padding)
            .frame(maxWidth: host == .tab ? Layout.tabMaxWidth : .infinity, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background {
            if host == .tab {
                Palette.background.ignoresSafeArea()
            }
        }
        .accessibilityIdentifier("smartMixing.\(hostIdentifier)")
    }

    private var hostIdentifier: String {
        switch host {
        case .tab: "tab"
        case .sheet: "sheet"
        case .rail: "rail"
        }
    }

    private var header: some View {
        HStack(alignment: .top, spacing: Layout.rowSpacing) {
            Image(systemName: "sparkles")
                .font(.title3.weight(.semibold))
                .foregroundStyle(Palette.goldText)
                .frame(width: ThemeMetrics.minimumHitTarget, height: ThemeMetrics.minimumHitTarget)
                .background(Palette.accent.opacity(ThemeMetrics.pillTintOpacity), in: RoundedRectangle(cornerRadius: ThemeMetrics.tileRadius))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: Layout.tightSpacing) {
                Text(SmartMixingCopy.title)
                    .font(.title3.weight(.bold))
                    .foregroundStyle(Palette.primaryText)
                    .accessibilityAddTraits(.isHeader)
                Text(SmartMixingCopy.subtitle)
                    .font(.footnote)
                    .foregroundStyle(Palette.secondaryText)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            if let onClose, host != .tab {
                Button(action: onClose) {
                    Image(systemName: host == .rail ? "sidebar.trailing" : "xmark")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(Palette.secondaryText)
                        .frame(width: ThemeMetrics.minimumHitTarget, height: ThemeMetrics.minimumHitTarget)
                        .background(Palette.panel2, in: host == .rail ? AnyShape(RoundedRectangle(cornerRadius: ThemeMetrics.tileRadius)) : AnyShape(Circle()))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(host == .rail ? "Hide Smart Mixing" : "Close")
                .accessibilityIdentifier("smartMixing.close")
            }
        }
    }

    private var badges: some View {
        // One row where the detail fits; on a narrow iPhone it wraps under
        // the badge instead of truncating.
        ViewThatFits(in: .horizontal) {
            HStack(spacing: Layout.rowSpacing) {
                badgeLabel
                badgeDetail.lineLimit(1)
                Spacer(minLength: 0)
            }
            VStack(alignment: .leading, spacing: Layout.rowSpacing) {
                badgeLabel
                badgeDetail.fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("smartMixing.badge")
    }

    private var badgeLabel: some View {
        Label(SmartMixingCopy.badge, systemImage: "checklist")
            .font(.caption.weight(.semibold))
            .foregroundStyle(Palette.goodText)
            .padding(.horizontal, Layout.badgePaddingH)
            .padding(.vertical, Layout.badgePaddingV)
            .background(Palette.good.opacity(ThemeMetrics.pillTintOpacity), in: Capsule())
            .overlay(Capsule().strokeBorder(Palette.good.opacity(ThemeMetrics.pillBorderOpacity), lineWidth: ThemeMetrics.hairline))
    }

    private var badgeDetail: some View {
        Text(SmartMixingCopy.badgeDetail)
            .font(.caption.monospaced())
            .foregroundStyle(Palette.tertiaryText)
    }

    private func diagnosisCard(_ message: String) -> some View {
        VStack(alignment: .leading, spacing: Layout.tightSpacing) {
            Text(message)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Palette.primaryText)
                .fixedSize(horizontal: false, vertical: true)
            Text(SmartMixingCopy.diagnosisSource(isPad: DeviceIdiom.isPad))
                .font(.caption)
                .foregroundStyle(Palette.tertiaryText)
        }
        .padding(Layout.cardPadding)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.panel2, in: RoundedRectangle(cornerRadius: ThemeMetrics.cardRadius))
        .overlay(RoundedRectangle(cornerRadius: ThemeMetrics.cardRadius).strokeBorder(Palette.borderSubtle, lineWidth: ThemeMetrics.hairline))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("smartMixing.diagnosis")
    }

    private func moveCard(event: CoachingEvent, move: SmartMixingMove) -> some View {
        VStack(alignment: .leading, spacing: Layout.rowSpacing) {
            HStack(spacing: Layout.rowSpacing) {
                Text(SmartMixingCopy.mainLRTag)
                    .font(.caption.weight(.bold).monospaced())
                    .foregroundStyle(Palette.goldText)
                    .padding(.horizontal, Layout.tagPaddingH)
                    .padding(.vertical, Layout.badgePaddingV)
                    .background(Palette.accent.opacity(ThemeMetrics.pillTintOpacity), in: RoundedRectangle(cornerRadius: Layout.tagRadius))
                Text(SmartMixingCopy.moveTitle(gainDb: move.gainDb, band: event.band))
                    .font(.headline)
                    .foregroundStyle(Palette.primaryText)
                    .lineLimit(1)
                Spacer(minLength: 0)
                StatusPill(text: SmartMixingCopy.proposed, tone: .gold)
            }
            HStack(spacing: Layout.tileSpacing) {
                SmartMixingTile(label: "FREQ", value: move.freqText)
                SmartMixingTile(label: "Q", value: move.qText)
                SmartMixingTile(label: "GAIN", value: move.gainText, highlight: true)
            }
            Label(SmartMixingCopy.safeStep, systemImage: "checkmark.shield")
                .font(.caption)
                .foregroundStyle(Palette.goodText)
            Button { selection.dismiss(event.id) } label: {
                Text(SmartMixingCopy.dismiss)
                    .font(.headline)
                    .foregroundStyle(Palette.primaryText)
                    .frame(maxWidth: .infinity, minHeight: ThemeMetrics.primaryActionHeight)
                    .background(Palette.surfaceRaised, in: RoundedRectangle(cornerRadius: Layout.buttonRadius))
                    .overlay(RoundedRectangle(cornerRadius: Layout.buttonRadius).strokeBorder(Palette.borderStrong, lineWidth: ThemeMetrics.hairline))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("smartMixing.dismiss")
        }
        .padding(Layout.cardPadding)
        .background(Palette.panel2, in: RoundedRectangle(cornerRadius: ThemeMetrics.cardRadius))
        .overlay(RoundedRectangle(cornerRadius: ThemeMetrics.cardRadius).strokeBorder(Palette.accent.opacity(ThemeMetrics.pillBorderOpacity), lineWidth: ThemeMetrics.hairline))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("smartMixing.move")
    }

    private func nextRow(_ next: CoachingEvent) -> some View {
        Button { selection.select(next.id) } label: {
            HStack(spacing: Layout.rowSpacing) {
                Text(SmartMixingCopy.next.uppercased())
                    .font(.caption2.weight(.bold))
                    .tracking(ThemeMetrics.pillTracking)
                    .foregroundStyle(Palette.tertiaryText)
                if let band = next.band {
                    Text(band.label.uppercased())
                        .font(.caption.weight(.bold).monospaced())
                        .foregroundStyle(Palette.band(band))
                        .padding(.horizontal, Layout.tagPaddingH)
                        .padding(.vertical, Layout.badgePaddingV)
                        .background(Palette.band(band).opacity(ThemeMetrics.pillTintOpacity), in: RoundedRectangle(cornerRadius: Layout.tagRadius))
                }
                Text(next.message)
                    .font(.footnote)
                    .foregroundStyle(Palette.secondaryText)
                    .lineLimit(1)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Palette.tertiaryText)
            }
            .padding(.horizontal, Layout.cardPadding)
            .frame(minHeight: ThemeMetrics.minimumHitTarget)
            .background(Palette.panel2, in: RoundedRectangle(cornerRadius: ThemeMetrics.cardRadius))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("smartMixing.next")
    }

    private var emptyCard: some View {
        Text(model.isMixOnTarget ? MixCopy.onTarget : SmartMixingCopy.empty)
            .font(.subheadline)
            .foregroundStyle(Palette.secondaryText)
            .fixedSize(horizontal: false, vertical: true)
            .padding(Layout.cardPadding)
            .frame(maxWidth: .infinity, minHeight: Layout.emptyMinHeight, alignment: .leading)
            .background(Palette.panel2, in: RoundedRectangle(cornerRadius: ThemeMetrics.cardRadius))
            .accessibilityIdentifier("smartMixing.empty")
    }

    private enum Layout {
        static let sectionSpacing: CGFloat = 14
        static let rowSpacing: CGFloat = 10
        static let tightSpacing: CGFloat = 3
        static let tileSpacing: CGFloat = 8
        static let padding: CGFloat = 18
        static let tabPadding: CGFloat = 20
        static let tabMaxWidth: CGFloat = 640
        static let cardPadding: CGFloat = 14
        static let badgePaddingH: CGFloat = 10
        static let badgePaddingV: CGFloat = 4
        static let tagPaddingH: CGFloat = 7
        static let tagRadius: CGFloat = 5
        static let buttonRadius: CGFloat = 14
        static let emptyMinHeight: CGFloat = 64
        static let minScale: CGFloat = 0.8
    }
}

private struct SmartMixingTile: View {
    let label: String
    let value: String
    var highlight = false

    var body: some View {
        VStack(alignment: .leading, spacing: Layout.spacing) {
            Text(label)
                .font(.caption2.weight(.semibold))
                .tracking(ThemeMetrics.pillTracking)
                .foregroundStyle(Palette.tertiaryText)
            Text(value)
                .font(.subheadline.weight(.semibold).monospacedDigit())
                .foregroundStyle(highlight ? Palette.goldText : Palette.primaryText)
                .lineLimit(1)
                .minimumScaleFactor(Layout.minScale)
        }
        .padding(Layout.padding)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.inset, in: RoundedRectangle(cornerRadius: ThemeMetrics.tileRadius))
        .accessibilityElement(children: .combine)
    }

    private enum Layout {
        static let spacing: CGFloat = 4
        static let padding: CGFloat = 8
        static let minScale: CGFloat = 0.7
    }
}
