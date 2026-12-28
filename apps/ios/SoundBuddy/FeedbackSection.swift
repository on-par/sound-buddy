import SoundBuddyKit
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Settings > Feedback: "Send feedback" opens the user's mail app on an email
/// to support, prefilled by `FeedbackEmail` (SoundBuddyKit). When nothing on
/// the device can open a `mailto:` link, it offers to copy the address
/// instead. The app sends nothing itself.
struct FeedbackSection: View {
    @Environment(\.openURL) private var openURL
    @State private var copyOfferOpen = false
    @State private var addressCopied = false

    var body: some View {
        Section {
            Button(FeedbackCopy.rowTitle) {
                openURL(FeedbackSection.email().url) { accepted in
                    if !accepted { copyOfferOpen = true }
                }
            }
            .foregroundStyle(Palette.primaryText)
            .accessibilityIdentifier("settings.feedback.send")
        } header: {
            Text(FeedbackCopy.sectionTitle)
        } footer: {
            Text(addressCopied ? FeedbackCopy.copiedNotice : FeedbackCopy.footer)
                .accessibilityIdentifier("settings.feedback.footer")
        }
        .listRowBackground(Palette.surface)
        .alert(FeedbackCopy.noMailTitle, isPresented: $copyOfferOpen) {
            Button(FeedbackCopy.copyAddress) {
                #if canImport(UIKit)
                UIPasteboard.general.string = FeedbackEmail.address
                #endif
                addressCopied = true
            }
            Button(FeedbackCopy.cancel, role: .cancel) {}
        } message: {
            Text(FeedbackCopy.noMailMessage)
        }
    }

    /// The email for this install: bundle version and build, OS and device.
    @MainActor
    private static func email() -> FeedbackEmail {
        FeedbackEmail(
            infoDictionary: Bundle.main.infoDictionary,
            systemName: UIDevice.current.systemName,
            systemVersion: UIDevice.current.systemVersion,
            deviceModel: FeedbackDevice.model(
                machine: machineIdentifier(),
                simulatorModel: ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"]
            )
        )
    }

    /// The hardware identifier from `uname`, for example "iPhone15,2".
    private static func machineIdentifier() -> String {
        var info = utsname()
        uname(&info)
        return withUnsafeBytes(of: &info.machine) { bytes in
            String(decoding: bytes.prefix(while: { $0 != 0 }), as: UTF8.self)
        }
    }
}
