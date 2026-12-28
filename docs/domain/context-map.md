# Context map

Phase 1 of the domain language work. This file maps the bounded contexts the code has today, the files each one owns, the hot shared files that make parallel work collide, and the Phase 2 rename slices. The words themselves are defined in [glossary.md](glossary.md).

All file:line references are at commit `c8f9257c`. Line counts are `wc -l` on non-test source files. Nothing in this file changes code or behavior. Phase 2 renames wait for the product owner's OK, and every user-facing name goes to Patrick first.

## 1. Bounded contexts

Each context lists what it owns and its main files. Paths are relative to the repo root.

### 1.1 Capture and devices

Owns: listing input and output devices, the board multitrack capture (`start-live` / `stop-live`), the rig (saved device and strip setup), strip labels and groups, mute and solo, the Measurement Input stream (`start-measurement`), meter cadence and analysis windows, microphone permission.

- Main process: `app/electron/ipc/live-capture.ts` (269), `app/electron/ipc/measurement-source.ts` (126), `app/electron/ipc/python-stream.ts` (180), `app/electron/ipc/shared.ts` (156), rig CRUD in `app/electron/settings.ts:599` onward.
- Renderer: `app/renderer/src/stores/liveCaptureStore.ts` (1141), `app/renderer/src/live-capture-panel.ts` (990), `app/renderer/src/LiveCapturePanel.tsx` (1330), `app/renderer/src/capture-lifecycle.ts` (434), `app/renderer/src/measurement-device-state.ts`, `app/renderer/src/measurement-source-hints.ts`, `app/renderer/src/SecondaryMeasurementPanel.tsx`, `app/renderer/src/LiveSourceSettings.tsx`, `app/renderer/src/rig-panel.ts`, `app/renderer/src/stores/rigStore.ts`, `app/renderer/src/RigControls.tsx`, `app/renderer/src/RigDialog.tsx`, `app/renderer/rig-kind.js`, `app/renderer/rig-reconcile.js`, `app/renderer/channel-labels.js`, `app/renderer/group-state.js`, `app/renderer/arm-state.js`, `app/renderer/preflight.js`.
- Engine side: `packages/audio-engine/scripts/stream.py` (958), `packages/audio-engine/src/stream/`.

### 1.2 Recording (takes and sessions)

Owns: the Record tab (mode id `record`, ADR-0170) and its take (Main + Measurement + record tracks), record tracks and record rigs, the record monitor and Hear, take playback, the recording folder fallback, and the multitrack session written by `start-live` in record mode.

- Main process: `app/electron/ipc/record-take.ts` (412), `app/electron/ipc/record-monitor.ts` (136), session finalize in `app/electron/ipc/live-capture.ts:247-262`.
- Renderer: `app/renderer/src/record-take.ts`, `app/renderer/src/record-tracks.ts`, `app/renderer/src/stores/recordTakeStore.ts`, `app/renderer/src/RecordPanel.tsx`, `app/renderer/src/RecordTransport.tsx`, `app/renderer/src/RecordTrackList.tsx`, `app/renderer/src/RecordRigBar.tsx`, `app/renderer/src/record-panel-view.ts`, `app/renderer/src/RecordSourceSettings.tsx`, `app/renderer/src/AnalyzeRecordControl.tsx`, `app/renderer/src/analyze-record.ts`, `app/renderer/src/record-transport.ts`, `app/renderer/src/recording-elapsed.ts`, `app/renderer/src/LiveSessionOffers.tsx`.
- Contract: `session.json` written by `packages/audio-engine/scripts/stream.py:281-299`.
- Gated by the `record` feature flag (`app/electron/feature-flags.ts:23-26`). The Record tab's own gate is `isRecordTabAvailable` / `isRecordTabReachable` in `app/renderer/src/simple-mode.ts` (flag on or a take running; hidden for Free users), not `MODE_FLAGS`.
- Shares `storageDir` with Settings ▸ Storage (one recording folder) and the `saved-rigs` entitlement with capture rigs, but record rigs (`recordRigs`) are not `CaptureRig`s.

### 1.3 Session workspace and Virtual Soundcheck playback

Owns: the Session tab (mode id `live`), the DAW style timeline, waveforms and peaks, loop and selection, playback of a recorded session through output routes, soundcheck buses.

- Main process: `app/electron/ipc/playback.ts` (214), `app/electron/ipc/waveform-peaks.ts` (143), `app/electron/playback.test.ts`.
- Renderer: `app/renderer/src/live-workspace-view.ts` (1175), `app/renderer/src/daw-shell-runtime.ts` (704), `app/renderer/src/LiveWorkspace.tsx`, `app/renderer/src/session-tab-*.ts`, `app/renderer/src/session-timeline-*.ts`, `app/renderer/src/timeline-*.ts`, `app/renderer/src/loopBrace.*.ts`, `app/renderer/src/soundcheck-*.ts`, `app/renderer/src/stores/soundcheckStore.ts`, `app/renderer/src/routingDrawer.ts`, `app/renderer/src/routingMatrix.ts`, `app/renderer/daw-*-state.js`, `app/renderer/track-workspace.js`, `app/renderer/playback-routing.js`.
- Engine side: `packages/audio-engine/scripts/playback.py` (691), `packages/audio-engine/scripts/waveform_peaks.py`, `packages/audio-engine/src/playback/`.
- Gated by the `session` feature flag (`app/electron/feature-flags.ts:14`).

### 1.4 Analysis and grading

Owns: file analysis (decode, levels, spectrum, loudness, clip events, channel activity), live window analysis, the report card, letter grades and scores, the grading rubric and strictness profile, symptoms and rules, recommendations, target curves (ideal profiles), instrument profiles, line check, ring out, phase doubling, mains hum, analysis history (Recent).

- Engine: `packages/audio-engine/src/analyze/` (decode, levels, spectrum, rules, narratives), `packages/audio-engine/src/profiles/`, `packages/audio-engine/src/report.ts`, `packages/audio-engine/src/summary.ts`, `packages/audio-engine/src/types.ts` (220), `packages/audio-engine/scripts/spectrum.py`, `levels.py`.
- Main process: `app/electron/ipc/analysis.ts` (268), `app/electron/ipc/run-analysis.ts`, `app/electron/storage.ts` (201, analysis summaries).
- Renderer: `app/renderer/grading.js` (804), `app/renderer/grading/`, `app/renderer/ideal-curves.js`, `app/renderer/instrument-profiles.js`, `app/renderer/live-adjustments-state.js` (1254), `app/renderer/grade-own-state.js`, `app/renderer/src/report-card.ts` (1095), `app/renderer/src/ReportCard*.tsx`, `app/renderer/src/grading-rubric.ts`, `app/renderer/src/GradingRubricEditor.tsx`, `app/renderer/src/ideal-profiles.ts`, `app/renderer/src/IdealProfileSelect.tsx`, `app/renderer/src/CurveEditorDialog.tsx`, `app/renderer/src/stores/analysisStore.ts`, `app/renderer/src/stores/analyzeEntryStore.ts`, `app/renderer/src/stores/idealProfilesStore.ts`, `app/renderer/src/stores/gradeContext.ts`, `app/renderer/src/line-check-*.ts`, `app/renderer/src/stores/lineCheckCaptureStore.ts`, `app/renderer/src/RingoutPanel.tsx`, `app/renderer/src/stores/ringoutStore.ts`, `app/renderer/src/PhaseDoublingDialog.tsx`, `app/renderer/src/mains-hum-warnings.ts`, `app/renderer/src/spectrum-*.ts`, `app/renderer/src/rta-display-model.ts`, `app/renderer/recent-services.js`, `app/renderer/src/RecentServicesPanel.tsx`, `app/renderer/batch-analysis.js`, `app/renderer/src/DirectoryPanel.tsx`.
- Shared DTO mirror: `packages/shared/src/analysis-payload.ts` (175) and the `AnalysisPayload*Dto` block in `app/electron/ipc/api.ts:652-811`.

### 1.5 Mixer and console (board link)

Owns: the read-only network link to an M32/X32 console over OSC (discovery, identity, live channel state, meters, strip detail, scene capture and inventory, scene diff), console network consent, and the Mixer tab channel view.

- Packages: `packages/console/src/` (scaling 498, console-surfaces 297, index 276, scene-capture 240, channel-strip 211, meters 170, read-only-guard 63), `packages/scene-inspector/src/` (parseScene 126, captureDiff 64, diffScenes 57), scene types in `packages/shared/src/index.ts:101-172`.
- Main process: `app/electron/ipc/console*.ts` (11 files, 1738 lines together), `app/electron/ipc/scene-capture-retry.ts`, `app/electron/scene-diff.ts`, `app/electron/console-network-consent.ts`, `app/electron/console-loader.ts`, `app/electron/scene-inspector-loader.ts`.
- Renderer: `app/renderer/src/ConsolePanel.tsx`, `app/renderer/src/stores/consoleStore.ts` (431), `app/renderer/src/ConsoleNetworkConsentDialog.tsx`, `app/renderer/src/stores/consoleNetworkConsentStore.ts`, `app/renderer/src/MixerPanel.tsx`, `app/renderer/src/mixer/` (view-model 607, inspector, attention, routing, peak-average, room-ring, console-support), `app/renderer/src/stores/mixerStore.ts`, `app/renderer/src/stores/mixerListenStore.ts`, `app/renderer/src/SceneChanges.tsx`, `app/renderer/src/stores/sceneDiffStore.ts`.
- CLI: `packages/cli/src/` (`buddy analyze`, `buddy diff`).
- Gated by the `console` and `mixer` feature flags (`app/electron/feature-flags.ts:15,18-22`).

### 1.6 Smart mixing

Owns: the Suggest and Approve rail, proposed moves, mixer assist (cloud through the user's Claude Code CLI, local through a user endpoint), its token store and budget, and the listen features sent with a question. The code calls this "mixer assist" almost everywhere; "smart mixing" appears in the gate `isSmartMixingEnabled` (`app/renderer/src/simple-mode.ts:66`).

- Main process: `app/electron/mixer-assist/` (prompt 324, claude-cli 211, local-endpoint 137, budget 91, secret-store 68, sanitize 29), `app/electron/ipc/mixer-assist.ts` (316).
- Renderer: `app/renderer/src/MixerAssistSettings.tsx`, `app/renderer/src/stores/mixerAssistStore.ts`, `app/renderer/src/mixer/assist-view.ts`, `app/renderer/src/mixer/assist-features.ts`, `app/renderer/src/mixer/proposed-moves.ts`, `app/renderer/src/mixer/listen-labels.ts`, `app/renderer/src/mixer/rules.ts`.
- iOS: `apps/ios/SoundBuddyKit/Sources/SoundBuddyKit/SmartMixingModel.swift`, `apps/ios/SoundBuddy/SmartMixingPanel.swift`.

### 1.7 Licensing

Owns: license keys, tier and status, trial, grace, refresh, Pro gating, checkout links.

- Package: `packages/license-policy/src/index.ts` (194).
- Main process: `app/electron/license.ts` (404), `app/electron/license-refresh.ts` (220), `app/electron/license-policy-loader.ts`, `app/electron/ipc/licensing.ts`, `app/electron/checkout.ts`, `app/electron/packaged-checkout.ts`.
- Renderer: `app/renderer/license-state.js` (170), `app/renderer/upgrade-prompt.js`, `app/renderer/upgrade-momentum.js`, `app/renderer/src/LicensePanel.tsx`, `app/renderer/src/LicenseChrome.tsx`, `app/renderer/src/SettingsPlanStatus.tsx`, `app/renderer/src/pro-gate-hold.ts`, `app/renderer/src/stores/licensingStore.ts`.
- Worker side: see 1.10.

### 1.8 App shell (renderer UI shell and main process wiring)

Owns: window and menu wiring, the preload bridge, IPC registration, settings persistence, workspace modes and tabs, feature flags, simple mode, onboarding, what's new, updates, crash reporting, telemetry, feedback.

- Main process: `app/electron/main.ts` (380, 12 IPC handlers of its own), `app/electron/preload.ts` (309), `app/electron/ipc.ts` (46, the registry), `app/electron/ipc/api.ts` (1445), `app/electron/settings.ts` (727), `app/electron/ipc/settings.ts` (224), `app/electron/feature-flags.ts`, `app/electron/updater.ts`, `app/electron/auto-updater.ts`, `app/electron/crash-reporting.ts`, `app/electron/telemetry.ts`, `app/electron/feedback.ts`, `app/electron/weekly-reminder.ts`.
- Renderer: `app/renderer/src/App.tsx` (434, 34 `app/renderer/createPortal` calls), `app/renderer/src/root-markup.html` (207, 29 island mount points), `app/renderer/src/inline-app.js` (533), `app/renderer/src/main.tsx`, `app/renderer/src/useElectron.ts`, `app/renderer/src/stores/bridge.ts`, `app/renderer/src/mock-sound-buddy.ts` (280), `app/renderer/src/mode-switch.ts`, `app/renderer/src/ModeTabs.tsx`, `app/renderer/src/simple-mode.ts`, `app/renderer/src/SettingsPanel.tsx` (704), `app/renderer/src/settings-help.ts`, `app/renderer/src/stores/settingsStore.ts`, `app/renderer/src/styles/app.css` (2021), `app/renderer/src/styles/tokens.css`, `app/renderer/onboarding-state.js`, `app/renderer/whats-new-state.js`, `app/renderer/update-download-state.js`.

### 1.9 Audio engine runtime and packaging

Owns: the bundled Python, sox and ffmpeg runtime, the engine loader, decode through ffmpeg, release, signing, notarization and update feed tooling.

- `app/build/afterPack.js` (438), `app/electron/ipc/engine-loader.ts`, `app/electron/bundled-cjs-loader.ts`, `packages/audio-engine/src/index.ts`, `packages/shared/src/release-*.ts`, `signing.ts`, `update-feed.ts`, `ffmpeg-audio-only.ts`, `python-prune.ts`, `scripts/release.sh`, `scripts/ci-*.mjs`.

### 1.10 Worker (sound-buddy-api)

Owns: Stripe webhooks, license minting and signing, activation, refresh, revocation, tester grants, the Founding count, feedback, crash and usage ingest, the waitlist, license and dunning email.

- `worker/src/index.ts` (180, routes at 140-154), `worker/src/tester-grants.ts` (517), `worker/src/delivery.ts` (323), `worker/src/license-sign.ts` (253), `worker/src/handlers/` (ingest 568, license-refresh 256, license 253, activate 197, invoice-paid 228, waitlist 186, and others), `worker/src/usage-signals.ts` (91), `worker/src/revocation.ts` (146), `worker/src/github-issues.ts` (176).

### 1.11 Site

Owns: the marketing pages, pricing and checkout links, the Founding count display, FAQ, waitlist form, and the `/download` Worker.

- `site/src/pages/`, `site/src/components/`, `site/src/lib/`, `site/src/download-worker.ts`, `site/scripts/check-*.mjs`.

### 1.12 iOS app

Owns: the iPhone and iPad app (Analyze, Mix, Smart Mixing tabs), its own RTA and target curves. Channel setup and console target selection for X32/M32 were removed for the 0.9.0 launch (ADR-0161 as amended).

- `apps/ios/SoundBuddyKit/Sources/SoundBuddyKit/` (72 Swift files, 10,823 lines; largest `AnalyzeModel.swift` 744), `apps/ios/SoundBuddy/` (largest `AnalyzeView.swift` 1601). It shares no source with the Mac app; shared words are listed in the glossary.

## 2. Code names to domain names

This table covers the names an agent is most likely to meet. "Persisted" means the name is stored on disk and a rename needs a migration.

| Code name | Kind | Where | Domain name | Notes |
|---|---|---|---|---|
| `measurementDeviceName` | settings key (persisted) | `app/electron/settings.ts:388`, `app/electron/ipc/api.ts:47` | Measurement Input | Device remembered by name. |
| `secondaryMeasurement` | store slice | `app/renderer/src/stores/liveCaptureStore.ts:349` | Measurement Input | UI label today is "Secondary Measurement Device" (`app/renderer/src/SecondaryMeasurementPanel.tsx:89`). |
| `measurement-source.ts`, `registerMeasurementSourceHandlers` | file, function | `app/electron/ipc/measurement-source.ts:51` | Measurement Input stream | The file name says "source" but it runs the Measurement Input device, not the board measurement channel. |
| `start-measurement`, `stop-measurement`, `measurement-event` | IPC channels | `app/electron/ipc/measurement-source.ts:56,97,122` | Measurement Input stream | Named in `app/electron/ipc/api.contract.test.ts` and the preload bridge. |
| `StartMeasurementOpts.channel` | IPC field | `app/electron/ipc/api.ts:168` | Measurement Input channel (one, mono) | Metered as one mono strip (`app/electron/ipc/measurement-source.ts:32-36`). |
| `measurementSource` | store field, rig field (persisted inside `rigs[]`) | `app/renderer/src/stores/liveCaptureStore.ts:297`, `app/renderer/src/rig-panel.ts:34` | Board measurement channel | Strip index; null means first strip. Not in the declared `CaptureRig` type (`app/renderer/src/rig-panel.ts:11-19`). |
| `#measurement-source` select, "Measurement Source" | DOM id, UI label | `app/renderer/src/LiveSourceSettings.tsx:103,107` | Board measurement channel | E2e specs pin the id. |
| `measurementChannels` | store field (not persisted) | `app/renderer/src/stores/recordTakeStore.ts:96` | Measurement channels | One token, mono `N` or stereo `N-M`. Row title is "Measurement input" (`app/renderer/src/record-take.ts:148`). |
| `RecordTakeSource`, `StartRecordTakeOpts.measurement` | IPC types | `app/electron/ipc/api.ts:175,190` | Take source | Device plus one channel token. |
| `StripConfig` | renderer type | `app/renderer/src/live-capture-panel.ts:51` | Strip | Same shape as `CaptureRigChannel`. |
| `CaptureRigChannel` | IPC type, persisted inside `rigs[].channelConfig` | `app/electron/ipc/api.ts:325` | Strip | Named "Channel". |
| `channelConfig` | rig field (persisted), store field | `app/electron/ipc/api.ts:355` | Strip list | An array of strips. |
| `channelLabels`, `channelGroups`, `inputInstrumentProfiles` | settings keys (persisted) | `app/electron/settings.ts:320,325,330` | Strip labels, strip groups, strip instrument profiles | All keyed by device name then strip token (`app/electron/ipc/api.ts:442-462`). |
| `tracks[]` in `session.json` | file key (persisted) | `packages/audio-engine/scripts/stream.py:286` | Session track (one per armed strip) | Read by `app/electron/ipc/playback.ts:25-28`. |
| `CaptureRig`, `rigs`, `activeRigId` | IPC type, settings keys (persisted) | `app/electron/ipc/api.ts:349`, `app/electron/settings.ts:297,303` | Rig | |
| `selectedChannel` | store field | `app/renderer/src/stores/liveCaptureStore.ts:303` | Selected strip | Strip index called "channel". |
| `focusedInputIndex` | store field | `app/renderer/src/stores/liveCaptureStore.ts:336` | Focused strip | Strip index called "input". |
| `appMode` `'live'` | mode id, persisted in `lastAppMode` | `app/renderer/src/mode-switch.ts:30`, `app/renderer/src/ModeTabs.tsx:35` | Session workspace | Tab label is "Session". |
| `'history'`, `'recent'` | mode ids | `app/renderer/src/mode-switch.ts:53`, `app/renderer/src/ModeTabs.tsx:33,38` | Recent (analysis history) | `history` redirects to `recent`. |
| `idealProfile`, `customIdealProfiles` | settings keys (persisted) | `app/electron/settings.ts:277,283` | Target curve | See glossary. |
| `gradingProfile`, `gradingRubric` | settings keys (persisted) | `app/electron/settings.ts:393,398` | Grading strictness, rubric overrides | |
| `MixerAssist*`, `ask-mixer-assist` and 4 other channels | types, IPC channels | `app/electron/ipc/api.ts:1077-1218`, `app/electron/ipc/mixer-assist.ts:28-34` | Smart mixing assist | |
| `mixerCloudAssistEnabled`, `mixerLocalAssistEnabled`, `mixerCloudAssistBinaryPath`, `mixerLocalAssistEndpoint`, `mixerLocalAssistModel` | settings keys (persisted) | `app/electron/settings.ts:443-463` | Smart mixing assist settings | |
| `mixer-assist-token.bin` | file name (persisted) | `app/electron/mixer-assist/secret-store.ts:6` | Smart mixing assist token | |
| `mixer`, `mixerAssistFeatures`, `mixerListen`, `mixerDynamics`, `mixerCloudAssistLogin` | feature flag ids (env tokens) | `app/electron/feature-flags.ts:27` | Mixer tab, smart mixing parts | Smart mixing needs `mixer` and `console` (`app/renderer/src/simple-mode.ts:66-67`). |
| `LicenseKind`, `tier`, `status` | types | `packages/license-policy/src/index.ts:20,46-47`, `app/electron/ipc/api.ts:864` | License kind, tier, status | |
| `coaching_shown`, `eq_change` source `coaching` | telemetry wire names | `app/electron/telemetry.ts:22-23,36`, `worker/src/usage-signals.ts:28` | Coaching card | Wire contract with the worker. |

## 3. Naming conflicts

Each item is one word with two meanings, or two words with one meaning. Evidence is file:line at `c8f9257c`.

### 3.1 One word, two or more meanings

1. **"Measurement source"** means the board strip in the UI and code (`app/renderer/src/LiveSourceSettings.tsx:103`, `app/renderer/src/live-capture-panel.ts:712-716`, `app/renderer/src/live-capture-panel.ts:466`), but the main-process file `app/electron/ipc/measurement-source.ts:3-9` is the Measurement Input device stream ("Secondary measurement-source domain"), and `MeasurementSourceKind` (`app/renderer/src/measurement-source-hints.ts:18`) classifies both. `app/renderer/src/stores/liveCaptureStore.ts:1036` also calls the device a "Secondary measurement source", and its status line says "Starting measurement source…" (`app/renderer/src/measurement-device-state.ts:218`).
2. **"Measurement input"** is the row title for the Measurement Input device on the Record settings row (`app/renderer/src/record-take.ts:148`), which actually picks Measurement channels, and the not-found error names the device (`app/renderer/src/record-take.ts:37`). The live picker for the same device is "Secondary Measurement Device" (`app/renderer/src/SecondaryMeasurementPanel.tsx:89`).
3. **"measurement channel(s)"** has three meanings: one mono metering channel on the live stream (`app/electron/ipc/measurement-source.ts:32-36`, `app/electron/ipc/api.ts:166-168`), a recorded mono or stereo token on a take (`app/renderer/src/stores/recordTakeStore.ts:94-96`), and the meter tick readings of the device stream (`lastMeasurementChannels`, `app/renderer/src/measurement-device-state.ts:296`).
4. **"channel"** means a device input index (`app/renderer/src/live-capture-panel.ts:48` `LiveDevice.channels` is an input count), a strip (`CaptureRigChannel`, `app/electron/ipc/api.ts:325`; `selectedChannel`, `app/renderer/src/stores/liveCaptureStore.ts:303`), a console channel on the M32 (`packages/console/src/channel-sends.ts:5`), and a file channel in analysis (`AnalysisPayloadChannelsDto`, `app/electron/ipc/api.ts:772`).
5. **"live"** means the Session tab mode id (`app/renderer/src/mode-switch.ts:30`, label "Session" at `app/renderer/src/ModeTabs.tsx:35`) and the board capture (`start-live`), but "Live" on Analyze is the Measurement Input listen on `start-measurement` (`app/electron/ipc/api.ts:184-186`, `app/renderer/src/analyze-entry.ts:3-8`).
6. **"session"** means the multitrack recording folder with `session.json` (`app/electron/ipc/live-capture.ts:254-260`), the Session tab and feature flag (`app/electron/feature-flags.ts:14`), and the time while capture runs (`sessionWindows`, `app/renderer/src/capture-lifecycle.ts:119`; "per-session, never persisted", `app/renderer/src/stores/liveCaptureStore.ts:306`). A take also writes a `session.json` (`app/electron/ipc/api.ts:258`) even though `app/renderer/src/record-take.ts:14` says "No Session, no timeline".
7. **"capture"** means the board multitrack stream (`CaptureRig`, `app/electron/ipc/api.ts:349`), a console scene capture (`start-console-scene-capture`, `app/electron/ipc/console.ts:221`), and a line check capture (`app/renderer/src/line-check-capture.ts`).
8. **"source"** means the board measurement channel (`measurementSource`), a take input (`RecordTakeSource`, `app/electron/ipc/api.ts:175`), the assist backend (`MixerAssistSource`, `app/electron/ipc/api.ts:1077`), how a custom curve was made (`app/electron/ipc/api.ts:403`), how duration was read (`app/electron/ipc/api.ts:751`), and who made an EQ change (`worker/src/usage-signals.ts:28`).
9. **"stream"** means the `stream.py` child process (`app/electron/ipc/python-stream.ts`), an ffprobe audio stream in the analysis payload (`app/electron/ipc/api.ts:684`), and a livestream recording in site copy.
10. **"profile"** means a target curve (`idealProfile`, `app/electron/settings.ts:277`), a grading strictness (`gradingProfile`, `app/electron/settings.ts:393`), and an instrument profile (`inputInstrumentProfiles`, `app/electron/settings.ts:330`). More detail in the glossary.
11. **"Main"** means the board's main mix row on a take (`app/renderer/src/record-take.ts:147`), labelled "Main input" while its device picker is "Input Device" (`app/renderer/src/LiveSourceSettings.tsx:65`).
12. **"monitor"** means a capture that only meters (`mode: 'monitor'`, `app/electron/ipc/api.ts:140`), the record monitor for armed inputs (`app/electron/ipc/api.ts:210-214`), and monitor mute and solo (`app/renderer/src/stores/liveCaptureStore.ts:305`).
13. **"bus"** means a soundcheck bus that routes playback tracks to an output (`app/electron/ipc/api.ts:386`) and a console mix bus (`packages/console/src/channel-sends.ts:5`).
14. **"baseline"** means the grading baseline (`GradeBaseline`, `app/renderer/src/report-card.ts:94`) and the preflight routing snapshot (`app/electron/ipc/api.ts:337`).
15. **"feedback"** means acoustic feedback in ring-out (`app/renderer/feedback-ringout-state.js:4`) and the user feedback dialog (`app/renderer/feedback-form-state.js:4`).
16. **"clip"** means a clip event (`packages/audio-engine/src/types.ts:95`) and a DAW timeline clip (`app/renderer/src/clip-selection.ts:4`).
17. **"band"** means one of seven frequency bands (`packages/audio-engine/src/bands.ts:3-4`) and also the letter score ranges (`app/renderer/grading.js:620`).
18. **"score"** means the grade score (`app/renderer/grading.js:620`) and the target match score (`packages/audio-engine/src/profiles/index.ts:41`), which the UI calls both "closeness" (`app/renderer/src/report-card.ts:407`) and "Match" (`app/renderer/src/spectrum-display.ts:315`).
19. **"broadcast"** is both a grading strictness id (`app/renderer/grading.js:94`) and a target curve id (`packages/audio-engine/src/profiles/index.ts:164`).

### 3.2 Two or more words, one meaning

1. **Strip** is also called track (`session.json` `tracks[]`, `packages/audio-engine/scripts/stream.py:286`; "Track N" at `app/renderer/src/live-capture-panel.ts:754`), channel (`CaptureRigChannel`, `channelConfig`, `channelLabels`), input (`inputInstrumentProfiles`, `focusedInputIndex`), lane (`"strip{i}"` lanes, `packages/audio-engine/scripts/stream.py:49-53`), and stem (one WAV per armed strip, `app/electron/ipc/live-capture.ts:198`).
2. **The mixing desk** is called board ("Apply to Board", `app/renderer/src/simple-mode.ts:64`; "board measurement channel"), console (tab, flag and package, `app/renderer/src/ModeTabs.tsx:36`), mixer (tab, `app/renderer/src/ModeTabs.tsx:37`), and desk (`changed-on-desk`, `app/renderer/src/mixer/proposed-moves.ts:11-17`). In `packages/` only "console" is used.
3. **Measurement Input** is called secondary measurement device, secondary measurement source, measurement device, room mic, and Measurement input (`app/renderer/src/SecondaryMeasurementPanel.tsx:89`, `app/renderer/src/stores/liveCaptureStore.ts:1036`, `app/electron/settings.ts:388`, `app/renderer/src/record-take.ts:37,148`).
4. **Smart mixing** is called mixer assist in nearly every identifier, setting and IPC channel (`app/electron/ipc/mixer-assist.ts:28-34`, `app/electron/settings.ts:443-463`), and Suggest and Approve (`app/renderer/src/simple-mode.ts:64`). Release notes say "The coaching feature is now called Smart mixing" (`app/assets/whats-new.md:3`), yet the Mac code keeps a separate coaching feature (live adjustment cards, `app/renderer/src/LiveMixAlert.tsx:49`, telemetry `coaching_shown` at `app/electron/telemetry.ts:22`). Whether Mac coaching is part of smart mixing is unverified and needs a product decision.
5. **Recent** is also History (`app/renderer/src/mode-switch.ts:53` redirects `history` to `recent`; tabs at `app/renderer/src/ModeTabs.tsx:33,38`), Recent Services (`app/renderer/recent-services.js:4`), and analysis summaries (`AnalysisSummary`, `app/electron/ipc/api.ts:596`).
6. **Pro access** is called tier, plan, entitlement, Pro and paid (`packages/license-policy/src/index.ts:46`, `app/renderer/src/SettingsPlanStatus.tsx:4-5`, `app/renderer/license-state.js:4`, `app/electron/license.ts:22-23`). A trial is Pro but not paid (`app/electron/license.ts:264`). Founding, lifetime and one-time name the same key kind (`app/electron/license.ts:28`, `worker/src/webhook.ts:53`).

## 4. Module seams and hot shared files

### 4.1 Hot shared files

These files are touched by work in almost every context. Two agents working on different contexts will both edit them and collide.

| File | Size | Evidence it is shared |
|---|---|---|
| `app/electron/ipc/api.ts` | 1445 lines | Imported by 71 non-test files (136 with tests). Holds DTOs for every context: settings, capture, take, analysis, console, smart mixing, licensing, playback. 19 commits touched it since 2026-09-05. |
| `app/renderer/src/stores/liveCaptureStore.ts` | 1141 lines | With `live-capture-panel.ts` it is imported by 58 non-test renderer files, including Mixer, Console, License, Ring Out, Report Card and Record files. It owns `appMode` (shell), `ringout` (analysis), the board measurement channel, the Measurement Input slice, mute and solo, session offers and coaching state (`app/renderer/src/stores/liveCaptureStore.ts:290-345`). |
| `app/renderer/src/live-capture-panel.ts` | 990 lines | Exports the `StripConfig`, `ChannelGroup` and `LiveDevice` types that most contexts import (`app/renderer/src/live-capture-panel.ts:48-52`), plus EQ pane, badge and device picker view code. |
| `app/electron/settings.ts` | 727 lines | One `SETTING_SPECS` table for every context (`app/electron/settings.ts:277-471`). 11 commits since 2026-09-05. A new setting also needs `UpdateSettingsPatch` and `AppSettings` in `api.ts` and the mock defaults in `app/renderer/src/mock-sound-buddy.ts:67`. |
| `app/electron/preload.ts` | 309 lines | One `createBridge` object with 73 `invoke` calls for all contexts. |
| `app/renderer/src/mock-sound-buddy.ts` | 280 lines | Mirrors the whole bridge and every settings default. 14 commits since 2026-09-05. |
| `app/electron/ipc.ts` | 46 lines | The registry; any new handler module adds a line here (`app/electron/ipc.ts:35-45`). Small, so low conflict cost. |
| `app/renderer/src/App.tsx` | 434 lines | 34 `createPortal` calls, one per island. 13 commits since 2026-09-05. |
| `app/renderer/src/root-markup.html` | 207 lines | 29 island mount points that `App.tsx` portals into. |
| `app/renderer/src/mode-switch.ts` | | 19 commits since 2026-09-05; every new workspace or gate touches it. |
| `app/renderer/src/SettingsPanel.tsx` | 704 lines | Settings for every context in one component. 12 commits since 2026-09-05. |
| `app/renderer/src/styles/app.css` | 2021 lines | The single stylesheet. The most touched source file: 34 commits since 2026-09-05. |
| `app/renderer/src/simple-mode.ts` | | Tab gates and the smart mixing gate. 10 commits since 2026-09-05. |

Commit counts come from `git log --since=2026-09-05 --name-only` (240 commits in that window).

### 4.2 Seams that already exist

- **Main-process IPC modules** are already split by context: one `register*Handlers` per file (`app/electron/ipc.ts:36-45`). Two contexts rarely touch the same handler file.
- **`packages/*`** are separate workspaces with their own tests: `console`, `scene-inspector`, `license-policy`, `audio-engine`, `cli`. Work inside one package does not collide with the app, unless a DTO in `api.ts` changes.
- **`SoundBuddyApi` sub-interfaces** (`AnalysisApi`, `LiveApi`, `ConsoleApi`, `MixerAssistApi`, `LicenseApi`, and others at `app/electron/ipc/api.ts:1061-1428`) already describe per-context slices. They live in one file.
- **Renderer stores** are mostly per context (`consoleStore`, `mixerStore`, `mixerAssistStore`, `recordTakeStore`, `licensingStore`, `idealProfilesStore`, `ringoutStore`). The exception is `liveCaptureStore`.
- **Worker, site and iOS** share no source with the Mac app.

### 4.3 Seams to cut (no behavior change)

1. Split `app/electron/ipc/api.ts` into one file per context under `app/electron/ipc/api/` and keep `api.ts` as a re-export barrel, so imports stay valid. It must stay dependency free (`app/electron/ipc/api.ts:7-10`).
2. Move `StripConfig`, `ChannelGroup`, `LiveDevice` out of `live-capture-panel.ts` into a small types module for the capture context.
3. Move `appMode` out of `liveCaptureStore` into a shell store, and `ringout` into `ringoutStore`.
4. Split `SETTING_SPECS` into per-context spec objects merged in `settings.ts`, keeping every stored key and default.
5. Split `app.css` by context once the above is done; this one is lower priority because CSS conflicts are easy to resolve.

## 5. Proposed Phase 2 PR slices

Rules for every slice: no behavior change; one context at a time; stored settings keys, `session.json` keys, rig fields, the token file name and feature flag env tokens stay readable, and if a key is renamed the PR adds a migration that reads the old key. User-facing labels change only after Patrick approves the wording. IPC channel names may stay as they are even when types are renamed; renaming a channel means updating `preload.ts`, `app/electron/ipc/api.contract.test.ts` and `mock-sound-buddy.ts` together.

| # | Slice | Files | Risk |
|---|---|---|---|
| 0 | Split `api.ts` by context (barrel kept) | `app/electron/ipc/api.ts`, new `app/electron/ipc/api/*.ts`, `app/electron/ipc/api.contract.test.ts` | Low. Type-only moves. Both tsc programs include the file (`app/electron/ipc/api.ts:7-10`), so both must still compile. No persisted or IPC names change. |
| 1 | Measurement Input names in code | `app/electron/ipc/measurement-source.ts` (rename to `measurement-input.ts`), `app/electron/ipc.ts`, `app/renderer/src/measurement-device-state.ts`, `app/renderer/src/SecondaryMeasurementPanel.tsx`, `app/renderer/src/stores/liveCaptureStore.ts` (`secondaryMeasurement` slice), `app/renderer/src/analyze-entry.ts` | Medium. Keep IPC channels `start-measurement`, `stop-measurement`, `measurement-event` and settings key `measurementDeviceName` unchanged (or migrate). Keep DOM ids `#secondary-measurement-*`, which e2e specs use. UI label "Secondary Measurement Device" to "Measurement Input" needs Patrick, and then `app/renderer/src/SecondaryMeasurementPanel.test.ts`, `app/renderer/src/SettingsPanel.test.ts:410-418` and e2e specs that assert text change with it. |
| 2 | Board measurement channel names | `app/renderer/src/live-capture-panel.ts:712-776`, `app/renderer/src/LiveSourceSettings.tsx`, `app/renderer/src/rig-panel.ts`, `app/renderer/src/stores/rigStore.ts`, `app/renderer/src/capture-lifecycle.ts`, `app/renderer/src/live-workspace-view.ts`, `app/renderer/live-adjustments-state.js`, `app/renderer/src/measurement-source-hints.ts` | High. `measurementSource` is persisted inside each saved rig (`app/renderer/src/rig-panel.ts:32-35,156`), so rig reads must accept the old field. Keep `#measurement-source` id. Label "Measurement Source" and suffix " · Measurement source" change only with Patrick's OK; tests that assert them: `app/renderer/src/LiveEqPane.test.ts:195`, `app/renderer/src/live-capture-panel.test.ts:1323-1332`. |
| 3 | Measurement channels on the take | `app/renderer/src/record-take.ts`, `app/renderer/src/stores/recordTakeStore.ts`, `app/renderer/src/RecordSourceSettings.tsx` | Low in code (`measurementChannels` is not persisted). Row title "Measurement input" to "Measurement channels" needs Patrick; tests: `app/renderer/src/record-take.test.ts:203`, `app/renderer/src/RecordSourceSettings.test.ts:43`, `app/tests/e2e/record-without-session.spec.ts` (Settings ▸ Audio ▸ Record test), `app/renderer/src/stores/recordTakeStore.test.ts:145`. |
| 4 | Strip vocabulary in types | `app/renderer/src/live-capture-panel.ts` (types), `app/electron/ipc/api.ts` (`CaptureRigChannel`), `app/renderer/src/stores/liveCaptureStore.ts` (`selectedChannel`, `focusedInputIndex`), callers | High because of fan-out (58 importers). Do after seam 4.3.2. Persisted names stay: `rigs[].channelConfig`, `channelLabels`, `channelGroups`, `inputInstrumentProfiles`, `session.json` `tracks[]`. Rename TypeScript names only, with aliases during the move. |
| 5 | Workspace mode ids | `app/renderer/src/mode-switch.ts`, `app/renderer/src/ModeTabs.tsx`, `app/renderer/src/simple-mode.ts`, `app/electron/feature-flags.ts` | Medium. `lastAppMode` stores `'live'` and other ids (`app/electron/ipc/api.ts:426-433`), so restore must map old ids. The `session` (ADR-0173) and `mixer` (v0.10.2) flags are default-on; `SOUND_BUDDY_FEATURES=-session` / `-mixer` turns them off. E2e specs select by `data-mode`. Could stay docs only. |
| 6 | Smart mixing names | `app/electron/ipc/mixer-assist.ts`, `app/electron/mixer-assist/*`, `app/electron/ipc/api.ts` (`MixerAssist*`), `app/renderer/src/stores/mixerAssistStore.ts`, `app/renderer/src/MixerAssistSettings.tsx`, `app/renderer/src/mixer/assist-*.ts` | High. Five persisted settings keys (`app/electron/settings.ts:443-463`) need migration if renamed; the token file `mixer-assist-token.bin` must stay readable; five IPC channels (`app/electron/ipc/mixer-assist.ts:28-34`); feature flag env tokens. Needs the coaching decision in 3.2.4 first. |
| 7 | Target curve and grading names | `app/renderer/ideal-curves.js`, `app/renderer/src/ideal-profiles.ts`, `app/renderer/src/stores/idealProfilesStore.ts`, `app/renderer/src/IdealProfileSelect.tsx`, `app/renderer/src/CurveEditorDialog.tsx`, `app/renderer/grading.js`, `app/renderer/src/grading-rubric.ts`, `packages/audio-engine/src/profiles/` | Medium. Persisted keys `idealProfile`, `customIdealProfiles`, `gradingProfile`, `gradingRubric` stay or migrate. `app/renderer/grading.golden.json` and `app/renderer/profile-drift.test.ts` pin values and ids. IPC `save-custom-ideal-profiles`. |
| 8 | Licensing words in comments and UI | `app/electron/license.ts`, `app/renderer/license-state.js`, `app/renderer/src/SettingsPlanStatus.tsx`, `app/renderer/src/pro-gate-hold.ts` | Low. Code already uses `tier`. Wire fields in signed keys and the worker (`kind`, `tier`, `typ`) must not change. UI copy changes need Patrick. |
| 9 | Split `liveCaptureStore` | `app/renderer/src/stores/liveCaptureStore.ts`, new shell store, `app/renderer/src/stores/ringoutStore.ts`, `app/renderer/src/ModeTabs.tsx`, `app/renderer/src/mode-switch.ts` | Medium. Pure structural move; many tests reach into the store state shape. |

Out of Phase 2 scope: telemetry event names (`coaching_shown`, `eq_change` and its `source` values) are a wire contract with the worker (`app/electron/telemetry.ts:22-36`, `worker/src/usage-signals.ts:28-51`) and should not be renamed by these slices. iOS names are a separate slice set if wanted.
