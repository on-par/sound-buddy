import SoundBuddyKit
import SwiftUI

/// `ConsoleSurfaces` reaches every view (tabs, the iPad rail and sheets)
/// through the environment, set once on the root in `SoundBuddyApp`. The
/// default is `.hidden`, the App Store build's state, so a view that somehow
/// misses the value errs toward showing less.
private struct ConsoleSurfacesKey: EnvironmentKey {
    static let defaultValue = ConsoleSurfaces.hidden
}

extension EnvironmentValues {
    var consoleSurfaces: ConsoleSurfaces {
        get { self[ConsoleSurfacesKey.self] }
        set { self[ConsoleSurfacesKey.self] = newValue }
    }
}

/// Removes the view (and its stack spacing) when `isShown` is false.
private struct ShownIf: ViewModifier {
    let isShown: Bool

    @ViewBuilder
    func body(content: Content) -> some View {
        if isShown {
            content
        }
    }
}

extension View {
    func shown(if isShown: Bool) -> some View {
        modifier(ShownIf(isShown: isShown))
    }
}
