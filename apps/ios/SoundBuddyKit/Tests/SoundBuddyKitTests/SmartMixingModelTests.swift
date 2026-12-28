import Foundation
import Testing
@testable import SoundBuddyKit

private let tolerance = 1e-9
private let maxStepDb = 3.0

private func bandEvent(_ band: Band, deviation: Double) -> CoachingEvent {
    CoachingEvent(
        id: "band-deviation-\(band.rawValue)", ruleType: .bandDeviation, severity: .suggestion, band: band,
        message: "\(band.label) message", data: ["deviationDb": .number(deviation)], source: .phoneMicEstimate, sessionTime: 1
    )
}

private let bass = bandEvent(.bass, deviation: 7)
private let lowMid = bandEvent(.lowMid, deviation: 4)
private let presence = bandEvent(.presence, deviation: -6.5)

private func model(
    events: [CoachingEvent] = [bass, lowMid, presence],
    selectedID: String? = nil,
    dismissedIDs: Set<String> = []
) -> SmartMixingModel {
    SmartMixingModel(events: events, selectedID: selectedID, dismissedIDs: dismissedIDs)
}

@Suite("SmartMixingModel selection")
struct SmartMixingModelSelectionTests {
    @Test func noEventsSelectsNothing() {
        let smartMixing = model(events: [])
        #expect(smartMixing.selected == nil)
        #expect(smartMixing.move == nil)
        #expect(smartMixing.next == nil)
        #expect(smartMixing.diagnosis == nil)
    }

    @Test func defaultsToTheFirstEvent() {
        let smartMixing = model()
        #expect(smartMixing.selected?.id == bass.id)
        #expect(smartMixing.diagnosis == "Bass message")
    }

    @Test func keepsTheChosenEventWhileItIsPresent() {
        #expect(model(selectedID: presence.id).selected?.id == presence.id)
    }

    @Test func fallsBackToTheFirstUndismissedWhenTheChosenEventIsGone() {
        #expect(model(selectedID: "band-deviation-mid").selected?.id == bass.id)
        #expect(model(selectedID: "band-deviation-mid", dismissedIDs: [bass.id]).selected?.id == lowMid.id)
    }

    @Test func aDismissedChoiceIsNotSelected() {
        #expect(model(selectedID: bass.id, dismissedIDs: [bass.id]).selected?.id == lowMid.id)
    }

    @Test func everythingDismissedSelectsNothing() {
        let smartMixing = model(dismissedIDs: [bass.id, lowMid.id, presence.id])
        #expect(smartMixing.selected == nil)
        #expect(smartMixing.next == nil)
    }

    @Test func nextIsTheFollowingUndismissedItemWrappingAround() {
        #expect(model().next?.id == lowMid.id)
        #expect(model(dismissedIDs: [lowMid.id]).next?.id == presence.id)
        #expect(model(selectedID: presence.id).next?.id == bass.id)
        #expect(model(selectedID: presence.id, dismissedIDs: [bass.id]).next?.id == lowMid.id)
    }

    @Test func nextIsNilWithASingleUndismissedItem() {
        #expect(model(events: [bass]).next == nil)
        #expect(model(dismissedIDs: [bass.id, lowMid.id]).next == nil)
    }
}

@Suite("SmartMixingModel move")
struct SmartMixingModelMoveTests {
    @Test func theMoveCarriesTheSuggestersFrequencyQAndGain() throws {
        let move = try #require(model().move)
        let expected = try #require(EQMoveSuggester.suggestion(for: bass))
        #expect(abs(move.freqHz - expected.freqHz) < tolerance)
        #expect(abs(move.q - expected.q) < tolerance)
        #expect(abs(move.gainDb - expected.gainDb) < tolerance)
    }

    @Test func theMoveFollowsTheSelectedEvent() throws {
        let move = try #require(model(selectedID: presence.id).move)
        let expected = try #require(EQMoveSuggester.suggestion(for: presence))
        #expect(move == SmartMixingMove(suggestion: expected))
        #expect(move.gainDb > 0)
    }

    @Test func anEventWithNoUsableDeviationHasNoMove() {
        let harsh = CoachingEvent(
            id: "harsh", ruleType: .harshness, severity: .warning, band: .presence,
            message: "Harsh", data: nil, source: .phoneMicEstimate, sessionTime: 1
        )
        let smartMixing = model(events: [harsh])
        #expect(smartMixing.selected?.id == harsh.id)
        #expect(smartMixing.move == nil)
    }

    @Test("gain never exceeds the ±3 dB step for deviations from −20 to +20")
    func gainNeverExceedsTheSafeStep() {
        for tenth in -200...200 where tenth != 0 {
            for band in Band.allCases {
                let event = bandEvent(band, deviation: Double(tenth) / 10)
                guard let move = model(events: [event]).move else {
                    Issue.record("no move for \(band) at \(tenth)")
                    continue
                }
                #expect(abs(move.gainDb) <= maxStepDb + tolerance)
            }
        }
    }

    @Test func tileTextShowsFrequencyQAndGain() throws {
        let move = try #require(model().move)
        #expect(move.freqText == "121 Hz")
        #expect(move.qText == "0.6")
        #expect(move.gainText == "\u{2212}3.0 dB")
        let high = try #require(model(selectedID: presence.id).move)
        #expect(high.freqText == "4.9 kHz")
        #expect(high.qText == "2.5")
        #expect(high.gainText == "+3.0 dB")
    }
}

@Suite("SmartMixingSelection")
struct SmartMixingSelectionTests {
    @Test func startsEmpty() {
        let selection = SmartMixingSelection()
        #expect(selection.selectedID == nil)
        #expect(selection.dismissedIDs.isEmpty)
    }

    @Test func selectingUndismissesThatEvent() {
        var selection = SmartMixingSelection()
        selection.dismiss(bass.id)
        selection.select(bass.id)
        #expect(selection.selectedID == bass.id)
        #expect(selection.dismissedIDs.isEmpty)
    }

    @Test func dismissingTheSelectedEventClearsTheChoice() {
        var selection = SmartMixingSelection()
        selection.select(bass.id)
        selection.dismiss(bass.id)
        #expect(selection.selectedID == nil)
        #expect(selection.dismissedIDs == [bass.id])
    }

    @Test func dismissingAnotherEventKeepsTheChoice() {
        var selection = SmartMixingSelection()
        selection.select(bass.id)
        selection.dismiss(lowMid.id)
        #expect(selection.selectedID == bass.id)
    }

    @Test func pruneForgetsDismissalsOfTipsThatCleared() {
        var selection = SmartMixingSelection()
        selection.dismiss(bass.id)
        selection.dismiss(presence.id)
        selection.prune(keeping: [bass, lowMid])
        #expect(selection.dismissedIDs == [bass.id])
    }
}

@Suite("SmartMixingCopy")
struct SmartMixingCopyTests {
    @Test func diagnosisSourceNamesTheDevice() {
        #expect(SmartMixingCopy.diagnosisSource(isPad: false) == "Phone mic estimate")
        #expect(SmartMixingCopy.diagnosisSource(isPad: true) == "iPad mic estimate")
    }

    @Test func honestCopy() {
        #expect(!SmartMixingCopy.title.isEmpty)
        #expect(SmartMixingCopy.subtitle == "On-device suggestions. Make the move on your console.")
        #expect(SmartMixingCopy.badge == "On-device rules")
        #expect(SmartMixingCopy.badgeDetail == "Suggestions come from rules on this device.")
        #expect(SmartMixingCopy.diagnosisSource(isPad: false) == "Phone mic estimate")
        #expect(SmartMixingCopy.safeStep == "Inside the ±3 dB safe step")
    }

    @Test func moveTitleFollowsTheGainSign() {
        #expect(SmartMixingCopy.moveTitle(gainDb: -3, band: .bass) == "Cut bass")
        #expect(SmartMixingCopy.moveTitle(gainDb: 2.5, band: .presence) == "Boost presence")
        #expect(SmartMixingCopy.moveTitle(gainDb: -1, band: nil) == "Cut")
    }
}

@Suite("SmartMixingFormat")
struct SmartMixingFormatTests {
    @Test(
        "signed dB",
        arguments: [
            (6.2, "+6.2 dB"),
            (-3.0, "\u{2212}3.0 dB"),
            (0.0, "0.0 dB"),
            (0.04, "0.0 dB"),
            (-0.04, "0.0 dB"),
        ]
    )
    func signedDb(value: Double, expected: String) {
        #expect(SmartMixingFormat.signedDb(value) == expected)
    }
}

@Suite("SmartMixingFormat frequency")
struct SmartMixingFormatFrequencyTests {
    @Test(
        "whole Hz below 1 kHz, one decimal of kHz from there up",
        arguments: [(80.0, "80 Hz"), (250.0, "250 Hz"), (999.4, "999 Hz"), (1000.0, "1.0 kHz"), (2500.0, "2.5 kHz"), (12000.0, "12.0 kHz")]
    )
    func freqText(hz: Double, expected: String) {
        #expect(SmartMixingFormat.freqText(hz) == expected)
    }
}
