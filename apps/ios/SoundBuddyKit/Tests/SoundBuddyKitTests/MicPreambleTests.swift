import Foundation
import Testing
@testable import SoundBuddyKit

/// A permission whose status and answer the test controls, counting requests.
private final class ScriptedPermission: MicPermission, @unchecked Sendable {
    var status: MicPermissionStatus
    var answer: Bool
    private(set) var requestCount = 0
    var onRequest: (@MainActor () -> Void)?

    init(status: MicPermissionStatus, answer: Bool = true) {
        self.status = status
        self.answer = answer
    }

    func request() async -> Bool {
        requestCount += 1
        if let onRequest { await onRequest() }
        status = answer ? .granted : .denied
        return answer
    }
}

/// An existing-style fake with no `status`: the protocol default applies.
private struct LegacyPermission: MicPermission {
    func request() async -> Bool { true }
}

@MainActor
private final class PreambleSource: LiveAudioSource {
    private(set) var startCount = 0
    func start(onReading: @escaping @MainActor (SpectrumReading) -> Void) throws { startCount += 1 }
    func stop() {}
}

@MainActor
@Suite("Mic preamble")
struct MicPreambleTests {
    fileprivate let source = PreambleSource()

    private func model(_ permission: MicPermission) -> AnalyzeModel {
        AnalyzeModel(permission: permission, source: source)
    }

    @Test("undetermined permission shows the preamble and asks nothing yet")
    func undeterminedShowsPreamble() async {
        let permission = ScriptedPermission(status: .undetermined)
        let model = model(permission)
        await model.appear()
        #expect(model.state == .micPreamble)
        #expect(permission.requestCount == 0)
        #expect(source.startCount == 0)
    }

    @Test("Continue triggers the system prompt and goes live when allowed")
    func continueGrants() async {
        let permission = ScriptedPermission(status: .undetermined, answer: true)
        let model = model(permission)
        await model.appear()
        await model.continueFromMicPreamble()
        #expect(permission.requestCount == 1)
        #expect(model.state == .live)
        #expect(source.startCount == 1)
    }

    @Test("Continue then Don't Allow lands on micDenied")
    func continueDenied() async {
        let permission = ScriptedPermission(status: .undetermined, answer: false)
        let model = model(permission)
        await model.appear()
        await model.continueFromMicPreamble()
        #expect(permission.requestCount == 1)
        #expect(model.state == .micDenied)
    }

    @Test("already granted skips the preamble")
    func grantedSkips() async {
        let permission = ScriptedPermission(status: .granted)
        let model = model(permission)
        await model.appear()
        #expect(model.state == .live)
    }

    @Test("already denied goes straight to micDenied, no preamble")
    func deniedSkips() async {
        let permission = ScriptedPermission(status: .denied, answer: false)
        let model = model(permission)
        await model.appear()
        #expect(model.state == .micDenied)
    }

    @Test("permissions without a status default to granted (existing fakes unchanged)")
    func defaultStatus() async {
        #expect(LegacyPermission().status == .granted)
        #expect(PreGrantedMicPermission().status == .granted)
        let model = model(LegacyPermission())
        await model.appear()
        #expect(model.state == .live)
    }

    @Test("Continue outside the preamble does nothing")
    func continueIgnoredElsewhere() async {
        let permission = ScriptedPermission(status: .granted)
        let model = model(permission)
        await model.continueFromMicPreamble()
        #expect(permission.requestCount == 0)
        #expect(model.state == .idle)
    }

    @Test("backgrounding during the preamble is safe and returns to it")
    func backgroundDuringPreamble() async {
        let permission = ScriptedPermission(status: .undetermined)
        let model = model(permission)
        await model.appear()
        model.enterBackground()
        #expect(permission.requestCount == 0)
        #expect(source.startCount == 0)
        await model.enterForeground()
        #expect(model.state == .micPreamble)
        #expect(permission.requestCount == 0)
    }

    @Test("backgrounding while the system prompt is up does not start the mic")
    func backgroundDuringPrompt() async {
        let permission = ScriptedPermission(status: .undetermined, answer: true)
        let model = model(permission)
        permission.onRequest = { model.enterBackground() }
        await model.appear()
        await model.continueFromMicPreamble()
        #expect(source.startCount == 0)
        #expect(model.state != .live)
        permission.onRequest = nil
        await model.enterForeground()
        #expect(model.state == .live, "granted in the prompt, so no second preamble")
    }

    @Test("the coaching placeholder never shows the on-target or quiet text during the preamble")
    func placeholder() async {
        let model = model(ScriptedPermission(status: .undetermined))
        await model.appear()
        #expect(model.coachingPlaceholder != CoachingStabilizer.onTargetMessage)
        #expect(model.coachingPlaceholder != QuietRoomDetector.hint)
        #expect(!model.coachingPlaceholder.isEmpty)
    }

    @Test("during the preamble the placeholder matches the mic-off state, not automatic listening")
    func placeholderMatchesMicOff() async {
        let preamble = model(ScriptedPermission(status: .undetermined))
        await preamble.appear()
        let denied = AnalyzeModel(permission: ScriptedPermission(status: .denied, answer: false), source: PreambleSource())
        await denied.appear()
        let idle = AnalyzeModel(permission: ScriptedPermission(status: .granted), source: PreambleSource())
        #expect(preamble.coachingPlaceholder == denied.coachingPlaceholder)
        #expect(preamble.coachingPlaceholder != idle.coachingPlaceholder)
    }
}
