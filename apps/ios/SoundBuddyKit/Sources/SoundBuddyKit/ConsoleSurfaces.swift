import Foundation

/// Which console-dependent surfaces the UI may show (App Store review
/// readiness, guideline 2.1(a)). With the console flag off, a user cannot
/// link a console, so copy that only makes sense with one ("Not in this
/// build", the Apply notes, the meter line, the Channels segment) would read
/// as placeholder text. Each surface is named so the rule stays readable;
/// all of them follow the `console` flag today.
public struct ConsoleSurfaces: Equatable, Sendable {
    /// Mix > Channels segment (needs a live console link for names).
    public let showsMixChannels: Bool
    /// The fader/level/GR meter line on each Mix attention card.
    public let showsMixMeterLine: Bool
    /// The footer naming features that are not in this build.
    public let showsUnreleasedFooter: Bool
    /// Copy about applying a move to the console: the no-console-link note,
    /// the EQ preview placeholder and the console band tile.
    public let showsApplyCopy: Bool

    public init(flags: FeatureFlags) {
        let console = flags.isEnabled(.console)
        showsMixChannels = console
        showsMixMeterLine = console
        showsUnreleasedFooter = console
        showsApplyCopy = console
    }

    /// The App Store build's state, and the safe default before flags resolve.
    public static let hidden = ConsoleSurfaces(flags: .allOff)
    public static let shown = ConsoleSurfaces(flags: .allOn)
}

/// Copy used in place of console-only copy when the console flag is off.
public enum ConsoleSurfaceCopy {
    /// The suggested-move panel's subtitle when there is no Apply button.
    public static let moveSubtitleWithoutConsole = "On-device suggestions. Make the move on your console."
}
