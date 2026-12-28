import Foundation
import Testing
@testable import SoundBuddyKit

@Suite("FeedbackEmail")
struct FeedbackEmailTests {
    private let email = FeedbackEmail(
        version: "0.9.0",
        build: "42",
        systemName: "iOS",
        systemVersion: "18.2",
        deviceModel: "iPhone15,2"
    )

    @Test("goes to support@soundbuddy.online")
    func address() {
        #expect(FeedbackEmail.address == "support@soundbuddy.online")
        #expect(FeedbackEmail.address.hasSuffix("@" + AboutLinks.host))
    }

    @Test("the subject names the app and its version")
    func subject() {
        #expect(email.subject == "Sound Buddy for iOS feedback (0.9.0)")
    }

    @Test("the body leaves room to write, then lists version, build, OS and device")
    func body() {
        #expect(email.body == "\n\n\n---\nSound Buddy 0.9.0 (42)\niOS 18.2\niPhone15,2\n")
    }

    @Test("missing or empty bundle values read as unknown", arguments: [nil as String?, ""])
    func missingVersion(value: String?) {
        let email = FeedbackEmail(version: value, build: value, systemName: "iOS", systemVersion: "18.2", deviceModel: "iPhone15,2")
        #expect(email.subject == "Sound Buddy for iOS feedback (unknown)")
        #expect(email.body.contains("Sound Buddy unknown (unknown)"))
    }

    @Test("reads version and build from an info dictionary")
    func fromInfoDictionary() {
        let info: [String: Any] = ["CFBundleShortVersionString": "0.9.0", "CFBundleVersion": "42"]
        let fromInfo = FeedbackEmail(infoDictionary: info, systemName: "iOS", systemVersion: "18.2", deviceModel: "iPhone15,2")
        #expect(fromInfo == email)
        let empty = FeedbackEmail(infoDictionary: nil, systemName: "iOS", systemVersion: "18.2", deviceModel: "iPhone15,2")
        #expect(empty.subject.contains("unknown"))
    }

    @Test("the URL is an exact, fully percent-encoded mailto")
    func url() {
        #expect(email.url.absoluteString ==
            "mailto:support@soundbuddy.online"
            + "?subject=Sound%20Buddy%20for%20iOS%20feedback%20%280.9.0%29"
            + "&body=%0D%0A%0D%0A%0D%0A---%0D%0ASound%20Buddy%200.9.0%20%2842%29%0D%0AiOS%2018.2%0D%0AiPhone15%2C2%0D%0A")
        #expect(email.url.scheme == "mailto")
    }

    @Test("characters that would break the query are encoded, and decode back to the same text")
    func encodingRoundTrip() throws {
        let tricky = FeedbackEmail(
            version: "1.0&body=x",
            build: "7+beta #2",
            systemName: "iPadOS",
            systemVersion: "18.2 (é?)",
            deviceModel: "iPad=14,3 %"
        )
        let raw = tricky.url.absoluteString
        let query = try #require(raw.split(separator: "?", maxSplits: 1).last)
        let pairs = query.split(separator: "&")
        #expect(pairs.count == 2)
        #expect(!query.contains(" ") && !query.contains("+") && !query.contains("#"))
        let decoded = Dictionary(uniqueKeysWithValues: pairs.map { pair -> (String, String) in
            let parts = pair.split(separator: "=", maxSplits: 1)
            return (String(parts[0]), String(parts[1]).removingPercentEncoding ?? "")
        })
        #expect(decoded["subject"] == tricky.subject)
        #expect(decoded["body"] == tricky.body.replacingOccurrences(of: "\n", with: "\r\n"))
    }
}

@Suite("FeedbackDevice")
struct FeedbackDeviceTests {
    @Test("a device reports its hardware identifier")
    func device() {
        #expect(FeedbackDevice.model(machine: "iPhone15,2", simulatorModel: nil) == "iPhone15,2")
        #expect(FeedbackDevice.model(machine: "iPad14,3", simulatorModel: "") == "iPad14,3")
    }

    @Test("a simulator reports the simulated model, marked as a simulator")
    func simulator() {
        #expect(FeedbackDevice.model(machine: "arm64", simulatorModel: "iPhone17,1") == "iPhone17,1 (Simulator)")
    }

    @Test("an empty identifier reads as unknown")
    func unknown() {
        #expect(FeedbackDevice.model(machine: "", simulatorModel: nil) == "unknown")
    }

    @Test("the OS line is name and version")
    func system() {
        #expect(FeedbackDevice.systemLabel(name: "iPadOS", version: "18.2") == "iPadOS 18.2")
    }
}

@Suite("FeedbackCopy")
struct FeedbackCopyTests {
    @Test("the copy names the address so the fallback is useful without Mail")
    func copy() {
        #expect(FeedbackCopy.rowTitle == "Send feedback")
        #expect(FeedbackCopy.footer.contains(FeedbackEmail.address))
        #expect(FeedbackCopy.noMailMessage.contains(FeedbackEmail.address))
        #expect(!FeedbackCopy.copyAddress.isEmpty)
        #expect(!FeedbackCopy.copiedNotice.isEmpty)
    }
}
