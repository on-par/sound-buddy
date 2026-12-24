# Domain glossary

Phase 1 of the domain language work. One preferred term per concept, a one-line definition of what the code means by it, and the other names the code uses today. The bounded contexts, the code-name table, the conflict list with evidence, and the Phase 2 rename slices are in [context-map.md](context-map.md).

All file:line references are at commit `c8f9257c`. This file changes no code. Where the code does not settle a question, the entry says "unverified". Renames in code wait for Phase 2 and the product owner's OK; user-facing names go to Patrick.

How to use it: when you write code, comments, tests or UI text, use the preferred term. When you read code, use the "Other names in code" column to find the same thing under its old names.

## 1. Measurement

Three user-facing names below are already approved. The table records whether the code agrees.

| Preferred term | Definition | Other names in code | Notes |
|---|---|---|---|
| **Measurement Input** (approved) | The computer audio device used as the room or measurement mic, picked in Settings > Audio. | "Secondary Measurement Device" (UI label, `app/renderer/src/SecondaryMeasurementPanel.tsx:89`), `secondaryMeasurement` (store slice, `app/renderer/src/stores/liveCaptureStore.ts:349`), `measurementDeviceName` (settings key, `app/electron/settings.ts:388`), "secondary measurement source" (`app/renderer/src/stores/liveCaptureStore.ts:1036`), "measurement source" (`app/electron/ipc/measurement-source.ts:3`), "room mic" (`app/renderer/src/record-take.ts:37`), "Measurement input" (`app/renderer/src/record-take.ts:148`). | The code agrees. It is any input device the Mac can see, including the built-in mic (`app/electron/ipc/api.ts:152-154`), remembered by name. With none chosen, Analyze listens on the system default input (`app/renderer/src/analyze-entry.ts:5-8`). It is also the "Measurement" source of a take (`app/electron/ipc/api.ts:190`). |
| **Measurement Input stream** | The metering-only `stream.py` process that reads one mono channel of the Measurement Input. | `start-measurement`, `stop-measurement`, `measurement-event` (IPC, `app/electron/ipc/measurement-source.ts:56,97,122`), "the Live RTA listen" (`app/electron/ipc/api.ts:186`). | Never records stems (`app/electron/ipc/measurement-source.ts:11-12`). When active it takes over the room slot from the board measurement channel (`app/renderer/src/live-capture-panel.ts:375-377`). |
| **Measurement Input channel** | The one device input the Measurement Input stream meters, chosen on Analyze. | `StartMeasurementOpts.channel` (`app/electron/ipc/api.ts:168`), `StartCaptureOpts.channel` (`app/renderer/src/measurement-device-state.ts:35`). | No approved user-facing name. Always mono (`app/electron/ipc/measurement-source.ts:32-36`). Do not confuse with Measurement channels. |
| **Board measurement channel** (approved) | The board strip used as the measurement source for the room reading. | `measurementSource` (`app/renderer/src/stores/liveCaptureStore.ts:297`), "Measurement Source" (UI label, `app/renderer/src/LiveSourceSettings.tsx:103`), " · Measurement source" suffix (`app/renderer/src/live-capture-panel.ts:466`), "Measuring: <label>" badge (`app/renderer/src/live-capture-panel.ts:775-778`). | The code agrees, with one detail: the value is a strip index into the strip list, and null means the first strip (`app/renderer/src/live-capture-panel.ts:712-716`). A strip can be a stereo pair, so the "channel" may be two device channels. Saved inside each rig, though the declared `CaptureRig` type omits it (`app/renderer/src/rig-panel.ts:11-19`). |
| **Measurement channels** (approved) | The channels of the Measurement Input that are recorded on a take. | `measurementChannels` (`app/renderer/src/stores/recordTakeStore.ts:96`), row title "Measurement input" (`app/renderer/src/record-take.ts:148`). | The code agrees, with two details: it is one channel token, mono `N` or a stereo pair `N-M`, so at most two channels (`app/renderer/src/record-take.ts:48-58`); it lives in memory only and is not saved to settings. Default is mono for a one-input device, otherwise the first stereo pair (`app/renderer/src/record-take.ts:60-64`). |
| **Measurement source kind** | The hint category shown under a measurement picker: board, built-in mic, measurement mic, external mic. | `MeasurementSourceKind` (`app/renderer/src/measurement-source-hints.ts:18`). | Covers both the board measurement channel and the Measurement Input. |
| **Room reading** | The spectrum and level the app treats as "the room": the Measurement Input when active, otherwise the board measurement channel. | "Room" (`app/renderer/src/live-capture-panel.ts:375-377`), "room RTA". | Unverified as a stable term; listed so the two sources are not confused. |

## 2. Devices, capture and strips

| Preferred term | Definition | Other names in code | Notes |
|---|---|---|---|
| **Device** | An audio input or output the Mac exposes, with an index, a name, a channel count and a sample rate. | `LiveDevice` (`app/renderer/src/live-capture-panel.ts:48`), `list-devices`, `list-output-devices` (IPC). | `LiveDevice.channels` is an input count, not a list. The index is used at runtime and the name is what gets saved. |
| **Input Device** | The device that carries the board's multitrack feed, picked in Settings > Audio. | "Input Device" (`app/renderer/src/LiveSourceSettings.tsx:65`), `selectedDevice`, `CaptureRig.deviceName`. | On a take, this device is the "Main" source. |
| **Device channel** | One numbered input on a device, 0-based in code and 1-based in UI. | `a`, `b` on a strip, "Ch N". | |
| **Channel token** | The text form of one strip or take source: `N` mono or `N-M` stereo pair. | `channels: string[]` (`app/electron/ipc/api.ts:134-135`), `RecordTakeSource.channels`. | |
| **Strip** | One configured input on the board capture: a mono device channel or a stereo pair, with an optional label. | `StripConfig` (`app/renderer/src/live-capture-panel.ts:51`), `CaptureRigChannel` (`app/electron/ipc/api.ts:325`), track ("Track N", `app/renderer/src/live-capture-panel.ts:754`; `tracks[]` in `session.json`), channel (`channelConfig`, `channelLabels`, `selectedChannel`), input (`inputInstrumentProfiles`, `focusedInputIndex`), lane (`strip{i}`, `packages/audio-engine/scripts/stream.py:49-53`). | The most overloaded concept. See context-map 3.2.1. |
| **Strip list** | The ordered strips of the current capture. | `channelConfig` (`app/electron/ipc/api.ts:355`). | Persisted inside each rig. |
| **Strip group** | A named, collapsible set of strips. | `ChannelGroup` (`app/renderer/src/live-capture-panel.ts:52`), `PersistedChannelGroup`, `channelGroups` (settings key). | |
| **Strip label** | The user's name for a strip, saved per device. | `channelLabels` (settings key, `app/electron/settings.ts:320`), `label`. | |
| **Rig** | A saved capture setup: device name, strip list, groups, board measurement channel, mode, folder and cadence. | `CaptureRig` (`app/electron/ipc/api.ts:349`), `rigs`, `activeRigId`, "capture rig", "saved rig". | Pro feature id `saved-rigs` (`app/electron/license.ts:120`). |
| **Capture** | The running board multitrack stream started by `start-live`, in monitor or record mode. | live capture, `start-live`, `liveSlot`. | "Capture" also names console scene capture and line check capture; prefer those full names. |
| **Monitor mode** | A capture that only meters and analyzes, writing nothing. | `mode: 'monitor'` (`app/electron/ipc/api.ts:140`). | Not the same as the record monitor (section 3). |
| **Arm** | Mark a strip or input to be written as a stem when recording. | `arm`, `armed` (`app/electron/ipc/api.ts:143-145`), `arm-state.js`. | |
| **Analysis window** | The rolling span of audio, in seconds, that each live analysis covers. | `windowSecs`, `window` events, `sessionWindows`. | |
| **Meter tick** | One fast level reading per strip, at the meter cadence. | `meter` events, `intervalSecs`, `intervalMs`, `meterIntervalMs`. | |
| **Preflight baseline** | A saved snapshot of strip assignments, diffed later to show routing drift. | `PreflightBaseline` (`app/electron/ipc/api.ts:337`), `preflight.js`. | Not the grading baseline. |
| **Mute and solo** | Monitor-only flags per strip; they never touch the console. | `mutedChannels`, `soloedChannels` (`app/renderer/src/stores/liveCaptureStore.ts:305-311`). | |

## 3. Recording

| Preferred term | Definition | Other names in code | Notes |
|---|---|---|---|
| **Take** | One press of Record on the Record tab: Main, Measurement and every track in the Record tab's list, recorded into one take folder. | `RecordTake` (`app/renderer/src/record-take.ts:24`), `start-record-take`, `stop-record-take` (IPC), `takeDir`. | Gated by the `record` flag. Writes a take-level `session.json` so it can play back (`app/electron/ipc/api.ts:258`). |
| **Main** | The take source that records the board's main mix from the Input Device. | "Main input" (`app/renderer/src/record-take.ts:147`), `main`, `mainChannels`. | No approved name yet. |
| **Take source** | One input of a take: a device plus one channel token. | `RecordTakeSource` (`app/electron/ipc/api.ts:175`). | |
| **Armed input** | One track of the Record tab's list as the take and monitor IPC carry it: `{ device, channels, label }`. | `ArmedRecordInput` (`app/electron/ipc/api.ts:206`), `armed`. | Before ADR-0170 these were armed on Analyze. |
| **Record track** | One row of the Record tab's track list: a device input, mono `N` or stereo `N-M` (M = N + 1), with a name. One input belongs to at most one track. | `RecordTrack` (`app/renderer/src/record-tracks.ts`), `RecordRigTrack` (saved form, by `deviceName`), "Ch 1", "Ch 1+2" (default names). | Not the Session workspace's Track (section 4). The active list is the `recordTracks` setting. |
| **Mono/stereo flip** | Changing a record track between mono and stereo on its row: pair with the next input (merging a mono track there), or turn a stereo track back to mono on its left input, which frees the right input (no track is added). | `flipTrack`, `flipWidth`. | Idle only. Blocked on the last input and when the next input is the left side of a stereo track. |
| **Record rig** | A saved, named record track list, recalled by device name. | `RecordRig` (`app/electron/ipc/api.ts`), `recordRigs` (settings key), `save-record-rigs` (IPC), Save Rig / Recall Rig. | Separate from the capture Rig (section 2). Recall never turns Hear on (ADR-0170). Pro feature id `saved-rigs`. |
| **Record monitor** | Meters for the record tracks, plus speaker output when Hear is on. | `start-record-monitor`, `record-monitor-event`, `RecordMonitorLevel`. | |
| **Hear** | Play the record tracks through the Mac's speakers while monitoring. | `hear` (`app/electron/ipc/api.ts:213`). | Off after a relaunch and after Recall Rig. |
| **Take playback** | Playing a finished take back as one mix. | `start-take-playback`, `take-playback-event`. | |
| **Session** | A multitrack recording folder from a capture in record mode: one stem per armed strip plus `session.json`. | `sessionDir`, `RecordedSessionSummary`, `list-recorded-sessions`, `read-session`. | "Session" also names the Session tab and the time a capture runs. See context-map 3.1.6. |
| **`session.json`** | The manifest of a session: name, createdAt, sampleRate and `tracks[]`. | `write_session_manifest` (`packages/audio-engine/scripts/stream.py:281-299`). | Persisted file contract; keys must not change. |
| **Stem** | One WAV file written for one armed strip or take source. | `file` in `tracks[]`, `RecordTakeFiles`. | |
| **Recording folder** | Where takes and sessions are written; defaults to `~/Music/Sound Buddy`. | "Recording folder" (Settings ▸ General and ▸ Storage), `storageDir` (settings key), `recordDir`, `usedDefaultDir`, "Record folder", "Storage folder" (old label). | One folder (ADR-0170). A take falls back to the default when it cannot be created. |

## 4. Session workspace and playback

| Preferred term | Definition | Other names in code | Notes |
|---|---|---|---|
| **Session workspace** | The Session tab: a DAW style timeline over a capture or a loaded session. | mode id `live` (`app/renderer/src/mode-switch.ts:30`), label "Session" (`app/renderer/src/ModeTabs.tsx:35`), flag `session`, "DAW workspace". | |
| **Track** | One row in the Session workspace, one per strip or stem. | `tracks[]`, `TrackPeaksDto`. | Same thing as a strip once recorded. |
| **Lane** | The waveform row the peaks stream draws for the mix or one strip. | `lanes`, `mix`, `strip{i}`. | |
| **Virtual Soundcheck** | Playing a recorded session back through output channels into the board. | `start-playback`, `set-playback-routes`, `playback.py`, Pro feature id `virtual-soundcheck`. | |
| **Route** | Which output channel a track plays to. | `routes`, `routingMatrix.ts`, `routingDrawer.ts`. | |
| **Soundcheck bus** | A saved name pattern that sends matching tracks to one output channel. | `SoundcheckBus` (`app/electron/ipc/api.ts:386`), `soundcheckBuses` (settings key). | Not a console mix bus. |

## 5. Analysis and grading

| Preferred term | Definition | Other names in code | Notes |
|---|---|---|---|
| **Analysis** | Measuring one file or one live window: levels, loudness, spectrum, bands, clip events, channel activity. | `analyze-file`, `AudioAnalysis` (`packages/audio-engine/src/types.ts:184`). | |
| **Analysis payload** | The full analysis result sent over IPC. | `AnalysisPayload` (`packages/shared/src/analysis-payload.ts:166`), `AnalysisPayloadDto` (`app/electron/ipc/api.ts:798`). | |
| **Report card** | The graded results view for a file or a live capture. | `report-card.ts`, mode id `reportcard`. | |
| **Letter grade** | The A to F result; starts at A and drops one letter per failed grading rule. | `computeGrade` (`app/renderer/grading.js:436`), `gradeLetter`, "Overall Grade". | |
| **Grade score** | The 0 to 100 number shown with the letter, kept inside the letter's range. | `score`; the ranges are in a variable named `bands` (`app/renderer/grading.js:620`). | Not the match score. |
| **Match score** | How close the measured spectrum is to the target curve, 0 to 100. | `matchScore` (`packages/audio-engine/src/profiles/index.ts:41`), "closeness" (`app/renderer/src/report-card.ts:407`), "Match" (`app/renderer/src/spectrum-display.ts:315`). | |
| **Grading strictness** | Casual or broadcast thresholds for grading. | `gradingProfile` (settings key), `GRADING_PROFILES` (`app/renderer/grading.js:92-95`), "Grading strictness" (`app/renderer/src/SettingsPanel.tsx:398`). | The id `broadcast` is also a target curve id ("Speech – Broadcast", `packages/audio-engine/src/profiles/index.ts:164-165`). |
| **Rubric** | The user's threshold overrides layered on the strictness profile. | `gradingRubric` (settings key), `GRADING_RUBRIC_KEYS` (`app/electron/ipc/api.ts:81`). | |
| **Grading rule** | One check that can cost a letter, such as true peak or tonal symptom. | `rule` ids in `grading.js`. | "Rule" also names rules-engine entries and narrative types. |
| **Rules engine** | The table of tonal checks that produces symptoms. | `RULE_TABLE` (`packages/audio-engine/src/analyze/rules.ts:112`), `HarshnessRule`. | |
| **Tonal symptom** | A rules-engine finding such as muddy or harsh. | `GradeSymptom` (`packages/audio-engine/src/analyze/rules.ts:89`), `ruleId`. | |
| **Recommendation** | A short fix suggestion on the report card. | `computeRecommendationItems`, `topFixes` (saved top 3, `app/renderer/src/report-card.ts:1028`), `suggestion`. | |
| **Target curve** | The relative EQ shape a mix is compared against. Built in or custom. | `IdealProfile` (`packages/audio-engine/src/profiles/index.ts:17`), `idealProfile` (settings key), `CustomIdealProfile` (`app/electron/ipc/api.ts:397`), "Ideal EQ profile" (`app/renderer/src/IdealProfileSelect.tsx:39`), "Ideal EQ curve (grading target)" (`app/renderer/src/GradingRubricEditor.tsx:94`), "Target: X" (`app/renderer/src/report-card.ts:168`), iOS `IdealCurve` (`apps/ios/SoundBuddyKit/Sources/SoundBuddyKit/Contracts/IdealCurve.swift:18`) and `customTargetCurves` (`apps/ios/SoundBuddyKit/Sources/SoundBuddyKit/CustomTargetStore.swift:12`). | Three names (profile, curve, target) for one concept. "Target curve" is the word the site and iOS copy use; "ideal curve" is the editor's word. Patrick to choose the user-facing one. |
| **Custom target curve** | A target curve the user drew or captured. | `customIdealProfiles` (settings key), ids prefixed `custom:` (`app/renderer/src/ideal-profiles.ts:25`), `save-custom-ideal-profiles` (IPC). | |
| **Band** | One of seven named frequency bands, sub bass to brilliance. | `BandKey` (`packages/audio-engine/src/bands.ts:3-4`). | "Band" also names letter ranges, Hz ranges in rules, and iOS 1/6-octave RTA bars. |
| **Band balance** | A band's level against the others, compared with the target curve. | `bandBalance`, "Band Balance". | |
| **Band targets** | A target curve reduced to one level per band. | `bandTargetsFromProfile` (`packages/audio-engine/src/profiles/index.ts:252`), iOS `bandTargets`. | |
| **Grading baseline** | The resolved target curve and band targets attached to a graded source. | `GradeBaseline`, `gradeBaseline`. | Not the preflight baseline. |
| **Instrument profile** | A seven-band shape for one kind of source (kick, vocal, and so on), inferred from the strip label. | `instrument-profiles.js`, `inputInstrumentProfiles` (settings key). | That same settings map also holds `custom:` target curve ids from line checks (`app/renderer/instrument-profiles.js:19-23`). |
| **Recording type** | A level classification of a recording: clipping, hot, dynamic service, low gain, quiet, good, normal. | `analyzeRecordingType`; `AnalysisSummary.recordingType` stores the label, not the id (`app/renderer/src/report-card.ts:1027`). | Not content type. |
| **Content type** | Speech, music, mixed or silence. | `contentType`, `AnalysisPayloadContentTypeDto` (`app/electron/ipc/api.ts:716`). | |
| **Clip event** | One run of clipped samples in a recording, graded by severity. | `ClipEvent`, `ClipSummary` (`packages/audio-engine/src/types.ts:95,100`), "brief overs". | "Clip" also names a DAW timeline clip (`app/renderer/src/clip-selection.ts:4`). |
| **Line check** | Solo one strip and capture its curve as a custom target for that strip. | `line-check-*.ts`, `lineCheckCalibrationEnabled` (settings key). | |
| **Ring-out** | The guided acoustic feedback removal workflow. | `feedback-ringout-state.js`, mode id `ringout`, `sb-ringout-profiles-v1` (`app/renderer/feedback-ringout-state.js:14`). | "Feedback" also names the user feedback dialog. |
| **Phase and doubling check** | A guided checklist for comb filtering. | `phase-doubling-state.js`, `PhaseDoublingDialog.tsx`. | |
| **Mains hum** | A sustained 50 or 60 Hz peak on a live strip. | `mains-hum.ts`, `mains-hum-warnings.ts`. | |
| **Live adjustments** | Per-strip suggestions during a capture, compared with instrument profiles. | `live-adjustments-state.js`, `liveAdjustmentsEnabled` (settings key), `LiveAdjustmentsPanel.tsx`. | |
| **Coaching card** | One live suggestion shown during a capture, with "I tried this". | `lapCoaching` (`app/renderer/src/LiveMixAlert.tsx:40-49`), telemetry `coaching_shown` (`app/electron/telemetry.ts:22`). | Release notes say coaching is now called smart mixing (`app/assets/whats-new.md:3`); the Mac code still treats it as separate. Unverified which is intended. |
| **Rule narrative** | Fixed template prose that explains a finding. | `rule-narrative.ts`, `report-card-troubleshooting.ts`. | |
| **AI narrative** | Prose written by the user's own model (local Ollama or the user's key). | Pro feature id `ai-narrative` (`app/electron/license.ts:120`), `packages/audio-engine/src/prompts/`. | Wiring in the app outside smart mixing is unverified. |
| **History record** | The saved summary of one analysis, listed under Recent. | `AnalysisSummary` (`app/electron/ipc/api.ts:596`), `save-analysis-summary`, `list-analysis-summaries`. | "Summary" also names CLI tables and clip or channel summaries. |
| **Recent** | The list of history records. | mode ids `recent` and `history` (`app/renderer/src/mode-switch.ts:53`), "Recent Services" (`app/renderer/recent-services.js:4`), tabs "History" and "Recent" (`app/renderer/src/ModeTabs.tsx:33,38`). | |
| **Directory analysis** | Analyzing every audio file in a folder. | mode id `dir`, `batch-analysis.js`, flag `directory`. | |

## 6. Mixer, console and smart mixing

| Preferred term | Definition | Other names in code | Notes |
|---|---|---|---|
| **Console** | The digital mixing desk itself (M32/X32), especially when reached over the network. | console (packages, IPC, tab), board, mixer, desk. | `packages/` use only "console". The app also says "board" for the desk as an audio source. Patrick to choose user-facing words. |
| **Board** | The desk as seen through its audio interface feed. | "board feed", "Board measurement channel", "Apply to Board" (`app/renderer/src/simple-mode.ts:64`). | Overlaps with console. |
| **Console link** | The read-only OSC connection to a console on the local network. | `console-link.ts`, `console-connection.ts`, `ConsoleLinkStateDto`. | Read only by construction (`packages/console/src/read-only-guard.ts`). |
| **Console network consent** | The user's permission for the app to reach the local network for the console. | `consoleNetworkConsentGranted` (settings key), `grant-console-network-consent`. | |
| **Console channel** | A numbered input channel on the console (1 to 32 on an M32). | `ConsoleChannelStateDto`, `channel` in `packages/console`. | Not a strip. |
| **Console mix bus** | A console output bus that channels send to. | `bus` in `packages/console/src/channel-sends.ts:5`. | Not a soundcheck bus. |
| **Scene** | A saved console state file (`.scn`). | `Scene` (`packages/shared/src/index.ts:123`), `parseScene`, `diffScenes`. | |
| **Scene capture** | Reading the console's current state into a scene. | `start-console-scene-capture` (`app/electron/ipc/console.ts:221`). | |
| **Mixer tab** | The channel view of the linked console. | mode id `mixer`, flag `mixer`, `mixerTabEnabled` (settings key), `MixerPanel.tsx`. | |
| **Smart mixing** | The product feature that suggests mix moves for the user to approve: the Suggest and Approve rail, proposed moves and the assist. | `isSmartMixingEnabled` (`app/renderer/src/simple-mode.ts:66`), mixer assist (all other identifiers), Suggest and Approve, iOS `SmartMixingModel`. | Renamed in #1850. Code identifiers still say mixer assist. |
| **Smart mixing assist** | The question and answer part of smart mixing, run by the user's own model. | `MixerAssist*` (`app/electron/ipc/api.ts:1077-1218`), `ask-mixer-assist` and four more channels (`app/electron/ipc/mixer-assist.ts:28-34`), `mixer*AssistEnabled` settings keys. | Cloud means the user's installed Claude Code CLI; local means a user endpoint. The app never proxies requests. |
| **Proposed move** | One suggested console change waiting for approval. | `proposed-moves.ts`, `MoveStatus` (`app/renderer/src/mixer/proposed-moves.ts:15`). | Console writes are locked in this build. |
| **Attention item** | A ranked mixer issue such as clipping or over-compression. | `attention.ts`, `mixerAttentionCap` (settings key). | |
| **Listen features** | Numbers derived on the Mac from listening to strips, sent with an assist question. No audio is sent. | `mixerListen` flag, `listen-labels.ts`, `MixerAssistListenFeature`. | |

## 7. Licensing

| Preferred term | Definition | Other names in code | Notes |
|---|---|---|---|
| **License key** | A signed key that unlocks Pro. | "SB1" key (`packages/license-policy/src/index.ts:13`), `activate-license`. | |
| **License kind** | Subscription or lifetime. | `LicenseKind` (`packages/license-policy/src/index.ts:20`, `app/electron/ipc/api.ts:864`). | |
| **Founding license** | A lifetime key bought once at the Founding price. | founding, lifetime, one-time (`app/electron/license.ts:28`, `worker/src/webhook.ts:53`). | Code kind is `lifetime`. |
| **Tier** | Free or Pro: the one input that gates features. | `tier` (`packages/license-policy/src/index.ts:46`), plan, entitlement, `isPro`. | Prefer "tier" in code. "Plan" and "entitlement" appear only in comments and UI. |
| **License status** | Valid, grace, expired, invalid, none, trial, trial-expired. | `status` (`app/electron/license.ts:101`). | |
| **Trial** | The 14 day Pro period from first launch. | `TRIAL_DAYS` (`app/electron/license.ts:73`, repeated in `app/renderer/license-state.js:23`). | A trial is Pro but not paid (`app/electron/license.ts:264`). |
| **Grace** | Days a lapsed subscription keeps Pro. | `GRACE_DAYS` (`packages/license-policy/src/index.ts:16`). | |
| **Pro feature** | A feature that needs the Pro tier. | `PRO_FEATURES` (`app/electron/license.ts:120`), `isEntitled`. | |
| **Tester grant** | A subscription-shaped key for testers, minted without Stripe. | `typ: "tester"` (`worker/src/tester-grants.ts:6-8`). | |
| **Revocation** | Removing Pro after a refund. | `revocation.ts`. | |

## 8. App shell and cross-cutting

| Preferred term | Definition | Other names in code | Notes |
|---|---|---|---|
| **Workspace mode** | Which top-level tab is showing. | `WorkspaceMode` (`app/renderer/src/mode-switch.ts:30`), `appMode`, `lastAppMode` (settings key). | Mode ids do not always match labels: `live` is "Session", `history` redirects to `recent`. |
| **Feature flag** | A workspace switch, off by default except `session` (default-on, ADR-0173) and `mixer` (default-on, v0.10.2). Settings ▸ Labs ▸ Feature flags turns any flag on or off; `SOUND_BUDDY_FEATURES` at launch wins over that, turning a flag on (`id`, `all`) or off (`-id`). | `FEATURE_FLAG_IDS` (`app/electron/feature-flags.ts`), `featureFlagOverrides` (settings key). | The Labs choices are saved as `featureFlagOverrides`; the env var is never saved. |
| **Session mix** | A captured session's mixer state: per-track fader, pan, mute, solo, destination, sends and direct out; group and aux buses; Main. Saved as `mix.json` beside `session.json`. When it exists, playback uses it instead of Routing. | `SessionMix` (`packages/shared/src/mix-model.ts`), `mix_engine.py`. | ADR-0168, ADR-0173. |
| **Bounce** | An offline render of a session mix to WAV files: Main plus every print bus, in `<session>/bounces/<UTC stamp>/`. | `bounce.py`, `start-bounce` IPC; with any insert, `render-mix-native` (sb-mix-engine). | Never leaves a half-written file that looks finished. |
| **Insert** | An Audio Unit effect in a track, bus or Main chain, in signal order. Can be bypassed. Heard in Bounce; live playback skips it for now. | `MixInsert` (`componentId` = type:subtype:manufacturer). | Not a send: an insert processes the whole signal in line. |
| **Print bus** | A group or aux bus marked `print: true`, so a bounce, or a take with Print processed mix on, writes it as its own WAV. | `MixBus.print`. | |
| **Processed print** | What a Record take sounds like through a session mix, written while it records: `main.wav` plus one WAV per print bus in `<take>/print/`, beside the dry stems. Opt-in on the Record tab ("Print processed mix"). | `sb-mix-engine live`, `RecordPrintOpts`, `record-print-event`. | ADR-0174. The dry stems are always recorded too. |
| **Simple mode and Advanced mode** | Two levels of UI detail. | `simple-mode.ts`, `advancedFeaturesEnabled` (settings key). | |
| **Usage signal** | One anonymous usage count event from an allow list. | `record-usage-signal`, `usageSignalEnabled` (settings key), `worker/src/usage-signals.ts`. | Event names are a wire contract with the worker. |
| **Feedback** | A user report sent from the app (bug, idea, question). | `FeedbackSubmission`, `submit-feedback`. | Not acoustic feedback. |

## 9. Words the code uses in more than one sense

Short list; evidence for each is in context-map section 3.

- **source**: board measurement channel, take source, assist backend, how a curve was made, how duration was read, who made an EQ change.
- **channel**: device input, strip, console channel, file channel.
- **session**: recorded session folder, Session tab, time a capture runs.
- **live**: Session tab mode id and board capture, versus "Live" on Analyze, which is the Measurement Input stream.
- **capture**: board capture, console scene capture, line check capture.
- **monitor**: monitor mode, record monitor, monitor mute and solo.
- **stream**: the `stream.py` process, an ffprobe audio stream, a livestream recording.
- **profile**: target curve, grading strictness, instrument profile, ring-out mic profile, line check capture.
- **baseline**: grading baseline, preflight baseline.
- **band**: frequency band, letter range, Hz range in a rule, RTA bar.
- **bus**: soundcheck bus, console mix bus.
- **feedback**: acoustic feedback (ring-out), user feedback.
- **clip**: clip event, DAW clip.
- **score**: grade score, match score, gain health score.
- **rule**: grading rule, rules-engine entry, narrative type.

## 10. Note on the word "agent"

The product feature that suggests mix moves is called **smart mixing**. Use that name in new docs, comments and UI text; existing identifiers still say "mixer assist" until a Phase 2 slice renames them. In this repo "agent" only has its ordinary software meanings, such as an HTTP user agent (`worker/src/github-issues.ts:17`) or an AI coding agent working on the repo.
