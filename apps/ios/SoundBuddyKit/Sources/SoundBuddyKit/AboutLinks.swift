import Foundation

/// Settings > About rows (App Store guideline 5.1.1(i): an in-app privacy
/// link). Every page is informational on soundbuddy.online and opens in
/// Safari; none leads to a download or a purchase (guideline 3.1.1).
public enum AboutLinkKind: String, CaseIterable, Sendable {
    case privacy
    case terms
    case support
    case mac
}

public struct AboutLink: Equatable, Identifiable, Sendable {
    public let kind: AboutLinkKind
    public let title: String
    public let url: URL

    public var id: AboutLinkKind { kind }
    public var accessibilityIdentifier: String { "settings.about.\(kind.rawValue)" }
}

public enum AboutLinks {
    public static let host = "soundbuddy.online"

    public static let all: [AboutLink] = AboutLinkKind.allCases.map(link)

    public static func link(_ kind: AboutLinkKind) -> AboutLink {
        switch kind {
        case .privacy: make(kind, title: AboutCopy.privacyTitle, path: "/privacy")
        case .terms: make(kind, title: AboutCopy.termsTitle, path: "/terms")
        case .support: make(kind, title: AboutCopy.supportTitle, path: "/support")
        case .mac: make(kind, title: AboutCopy.macTitle, path: "/mac")
        }
    }

    private static func make(_ kind: AboutLinkKind, title: String, path: String) -> AboutLink {
        var components = URLComponents()
        components.scheme = "https"
        components.host = host
        components.path = path
        // Built from constants above, so it is always a valid URL.
        return AboutLink(kind: kind, title: title, url: components.url!)
    }
}

/// The Version row: marketing version and build, plus a visible marker on a
/// console-preview (TestFlight tester) build so a release candidate can be
/// told apart on the device.
public enum AboutVersion {
    public static let consolePreviewMarker = "console preview"
    public static let unknownPart = "unknown"

    public static func label(version: String?, build: String?, isConsolePreviewBuild: Bool) -> String {
        let base = "\(nonEmpty(version)) (\(nonEmpty(build)))"
        return isConsolePreviewBuild ? "\(base) · \(consolePreviewMarker)" : base
    }

    public static func label(infoDictionary: [String: Any]?, isConsolePreviewBuild: Bool) -> String {
        label(
            version: infoDictionary?["CFBundleShortVersionString"] as? String,
            build: infoDictionary?["CFBundleVersion"] as? String,
            isConsolePreviewBuild: isConsolePreviewBuild
        )
    }

    private static func nonEmpty(_ value: String?) -> String {
        guard let value, !value.isEmpty else { return unknownPart }
        return value
    }
}

public enum AboutCopy {
    public static let sectionTitle = "About"
    public static let privacyTitle = "Privacy Policy"
    public static let termsTitle = "Terms"
    public static let supportTitle = "Support"
    public static let macTitle = "Sound Buddy for Mac"
    /// Appendix B "Accurate now" wording; Patrick to confirm.
    public static let macDetail = "A separate desktop app. Details at soundbuddy.online/mac."
    public static let versionTitle = "Version"
}

extension DebugLaunchOptions {
    /// `-settingsAbout` (with `-openSettings`): Settings scrolls to About, so
    /// a simulator proof can capture it without a tap. DEBUG only in the app.
    public static let settingsAboutFlag = "-settingsAbout"

    public static func scrollsSettingsToAbout(_ arguments: [String]) -> Bool {
        arguments.contains(settingsAboutFlag)
    }
}
