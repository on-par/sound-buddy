import Foundation

/// Settings > Send feedback: an email to support, prefilled with the facts a
/// bug report needs (app version and build, OS, device model). The app only
/// hands the `mailto:` URL to the system; the user's mail app sends it, so
/// the app itself still has no networking code.
public struct FeedbackEmail: Equatable, Sendable {
    public static let address = "support@soundbuddy.online"
    public static let unknownPart = AboutVersion.unknownPart
    /// Blank lines above the details, so the user writes at the top.
    private static let writingRoom = "\n\n\n"
    private static let detailsRule = "---"

    public let subject: String
    public let body: String

    public init(version: String?, build: String?, systemName: String, systemVersion: String, deviceModel: String) {
        let version = Self.nonEmpty(version)
        subject = "Sound Buddy for iOS feedback (\(version))"
        body = Self.writingRoom + [
            Self.detailsRule,
            "Sound Buddy \(version) (\(Self.nonEmpty(build)))",
            FeedbackDevice.systemLabel(name: systemName, version: systemVersion),
            deviceModel,
        ].joined(separator: "\n") + "\n"
    }

    public init(infoDictionary: [String: Any]?, systemName: String, systemVersion: String, deviceModel: String) {
        self.init(
            version: infoDictionary?["CFBundleShortVersionString"] as? String,
            build: infoDictionary?["CFBundleVersion"] as? String,
            systemName: systemName,
            systemVersion: systemVersion,
            deviceModel: deviceModel
        )
    }

    /// `mailto:` with subject and body percent-encoded per RFC 6068: only
    /// unreserved characters stay literal, and line breaks travel as CRLF.
    public var url: URL {
        let query = "subject=\(Self.encode(subject))&body=\(Self.encode(body))"
        // The address is a constant and the query is fully percent-encoded,
        // so this is always a valid URL.
        return URL(string: "mailto:\(Self.address)?\(query)")!
    }

    private static let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")

    private static func encode(_ text: String) -> String {
        let crlf = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\n", with: "\r\n")
        // Every character outside `unreserved` has a UTF-8 percent encoding,
        // so this cannot fail.
        return crlf.addingPercentEncoding(withAllowedCharacters: unreserved)!
    }

    private static func nonEmpty(_ value: String?) -> String {
        guard let value, !value.isEmpty else { return unknownPart }
        return value
    }
}

/// The device lines of the feedback email. The app target reads the raw
/// values (UIDevice, uname); the wording is decided here.
public enum FeedbackDevice {
    public static let simulatorMarker = "(Simulator)"

    /// `machine` is the hardware identifier (for example "iPhone15,2"). A
    /// simulator reports its host CPU there, so its simulated model wins.
    public static func model(machine: String, simulatorModel: String?) -> String {
        if let simulatorModel, !simulatorModel.isEmpty {
            return "\(simulatorModel) \(simulatorMarker)"
        }
        return machine.isEmpty ? FeedbackEmail.unknownPart : machine
    }

    public static func systemLabel(name: String, version: String) -> String {
        "\(name) \(version)"
    }
}

public enum FeedbackCopy {
    public static let sectionTitle = "Feedback"
    public static let rowTitle = "Send feedback"
    public static let footer = "Opens an email to \(FeedbackEmail.address) with your app version and device model filled in."
    public static let noMailTitle = "Mail is not set up"
    public static let noMailMessage = "Copy \(FeedbackEmail.address) and write to us from any email app."
    public static let copyAddress = "Copy address"
    public static let cancel = "Cancel"
    public static let copiedNotice = "Address copied."
}
