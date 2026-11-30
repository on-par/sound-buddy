import Foundation
import Testing
@testable import SoundBuddyKit

@Suite("AboutLinks")
struct AboutLinksTests {
    private static let allowedPaths: Set<String> = ["/privacy", "/terms", "/support", "/mac"]

    @Test("there is exactly one link per kind, in display order")
    func oneLinkPerKind() {
        #expect(AboutLinks.all.map(\.kind) == AboutLinkKind.allCases)
        #expect(AboutLinkKind.allCases == [.privacy, .terms, .support, .mac])
    }

    @Test("every link is https on soundbuddy.online with an allowed path and no query or fragment", arguments: AboutLinks.all)
    func linkShape(link: AboutLink) throws {
        let components = try #require(URLComponents(url: link.url, resolvingAgainstBaseURL: false))
        #expect(components.scheme == "https")
        #expect(components.host == "soundbuddy.online")
        #expect(Self.allowedPaths.contains(components.path))
        #expect(components.query == nil)
        #expect(components.fragment == nil)
        #expect(components.port == nil)
        #expect(components.user == nil)
        #expect(!link.title.isEmpty)
    }

    @Test("each kind maps to its own page")
    func kindToPath() {
        let paths = Dictionary(uniqueKeysWithValues: AboutLinks.all.map { ($0.kind, $0.url.path) })
        #expect(paths == [.privacy: "/privacy", .terms: "/terms", .support: "/support", .mac: "/mac"])
        #expect(AboutLinks.link(.privacy).url.path == "/privacy")
    }

    @Test("no link points at the download page (no purchase path from the app)")
    func noDownload() {
        for link in AboutLinks.all {
            #expect(!link.url.absoluteString.lowercased().contains("download"))
        }
    }

    @Test("every link has a distinct accessibility identifier under settings.about")
    func identifiers() {
        let ids = AboutLinks.all.map(\.accessibilityIdentifier)
        #expect(Set(ids).count == ids.count)
        #expect(ids.allSatisfy { $0.hasPrefix("settings.about.") })
        #expect(AboutLinks.link(.privacy).accessibilityIdentifier == "settings.about.privacy")
    }
}

@Suite("AboutVersion")
struct AboutVersionTests {
    @Test("a release-candidate label has version and build and no preview marker")
    func releaseCandidate() {
        let label = AboutVersion.label(version: "0.1.0", build: "18", isConsolePreviewBuild: false)
        #expect(label.contains("0.1.0"))
        #expect(label.contains("18"))
        #expect(!label.contains(AboutVersion.consolePreviewMarker))
    }

    @Test("a console-preview label carries the visible marker")
    func preview() {
        let label = AboutVersion.label(version: "0.1.0", build: "18", isConsolePreviewBuild: true)
        #expect(label.contains("0.1.0"))
        #expect(label.contains("18"))
        #expect(label.contains(AboutVersion.consolePreviewMarker))
        #expect(label != AboutVersion.label(version: "0.1.0", build: "18", isConsolePreviewBuild: false))
    }

    @Test("missing or empty bundle values still give a readable label", arguments: [nil as String?, ""])
    func missing(value: String?) {
        let label = AboutVersion.label(version: value, build: value, isConsolePreviewBuild: false)
        #expect(label.contains(AboutVersion.unknownPart))
    }

    @Test("reads CFBundleShortVersionString and CFBundleVersion from an info dictionary")
    func fromInfoDictionary() {
        let info: [String: Any] = ["CFBundleShortVersionString": "1.2.3", "CFBundleVersion": "42"]
        #expect(AboutVersion.label(infoDictionary: info, isConsolePreviewBuild: false)
            == AboutVersion.label(version: "1.2.3", build: "42", isConsolePreviewBuild: false))
        #expect(AboutVersion.label(infoDictionary: nil, isConsolePreviewBuild: false).contains(AboutVersion.unknownPart))
    }
}

@Suite("Settings About launch option")
struct SettingsAboutLaunchOptionTests {
    @Test("-settingsAbout asks Settings to scroll to About; nothing else does")
    func flag() {
        #expect(DebugLaunchOptions.scrollsSettingsToAbout(["-openSettings", "-settingsAbout"]))
        #expect(!DebugLaunchOptions.scrollsSettingsToAbout(["-openSettings"]))
        #expect(!DebugLaunchOptions.scrollsSettingsToAbout([]))
    }
}
