# Analysis decodes every input once through ffmpeg into an engine owned scratch WAV holding only the active channels

- Status: Accepted
- Date: 2026-12-01

## Context

Before this change each analyzer opened the user's file on its own. `sox stat` chose a decoder by file extension, so an
AAC stream in an MP4 container saved with an `.mp3` name went to the MP3 decoder and produced nonsense levels.
`spectrum.py` tried libsndfile first and fell back to an ffmpeg pipe. `ebur128` used ffmpeg. The three measurements
could disagree about what the file even contained.

Multichannel files had a second problem. Every analyzer averaged or summed all channels, so one live channel among
seven silent ones read between about 9 and 18 dB low depending on the analyzer, and ffmpeg's layout aware loudness weighting gives the LFE slot of a 7.1 layout
zero weight. The app also ran its own video extract with `-ac 2`, which downmixed before analysis.

Issues #1866 and #1867 ask for one decode and for grading only the channels that carry audio.

## Decision

### 1. `analyzeAudio` owns one decode step

`packages/audio-engine/src/analyze/decode.ts` runs before every analyzer, for the app and the CLI alike.

1. Probe the original with `ffprobe -select_streams a`. The first audio stream is the one analyzed. No audio stream is
   the typed error `no_audio_stream`. A probe that ffmpeg cannot read is `decode_failed`.
2. Scan each channel with `astats` into a null sink (no scratch file). A channel is silent when its RMS is below
   -70 dBFS and its peak is below -60 dBFS, or when its RMS is more than 40 dB below the loudest channel. The thresholds
   are one config object in `channel-activity.ts`. No active channel is `no_active_channels`, and nothing is graded.
3. Decode once to a float32 WAV at the native sample rate, `-rf64 auto` so files above 4 GB stay valid. Only the active
   channels are kept, in index order, through an explicit unity `pan` filter. No filter runs when every channel is
   active and there are at most two. `-ac` is never used.
4. Check the decoded length against the stream duration, else the format duration, with a tolerance of the larger of
   1 second and 1 percent. For formats whose duration ffprobe estimates from the bitrate (`mp3`, `aac`, `ac3`, `eac3`,
   `dts`, `amr`) a demux only pass confirms the packet duration and the result records `durationSource: "packets"`.
   Any other mismatch is `duration_mismatch`, carrying both numbers. There is no fallback decoder.
5. sox, `spectrum.py` and `ebur128` all read the scratch WAV.

Active channel modes are `mono`, `stereo` (two active channels in index order) and `multichannel` (more than two). For
`multichannel`, `ebur128` runs twice: once on the N channel file for the true peak (the maximum over channels) and once
through a `pan=mono` channel mean for integrated loudness and loudness range, recorded as `loudness.basis =
"channel_mean"`. Mono and stereo use `"program"`.

### 2. The engine owns the scratch lifecycle

- Directory `os.tmpdir()/sound-buddy-analysis`, file `sb-analysis-<random>.wav`, overridable with `opts.scratchDir`.
- The file is removed in a `finally` inside `analyzeAudio` on success, failure and abort.
- On entry, `sb-analysis-*.wav` files older than 6 hours are deleted as crash leftovers.
- Before decoding, the needed bytes (duration times rate times active channels times 4) are compared with free space
  from `fs.statfs`. Less than 1.1 times the estimate is `insufficient_scratch_space`.

### 3. Typed errors and an additive payload

`AnalysisError` carries one of five codes: `no_audio_stream`, `no_active_channels`, `decode_failed`,
`duration_mismatch`, `insufficient_scratch_space`. Its message is the user facing sentence. The app's `runAnalysis`
returns the code on the error outcome. Timeouts, aborts and a missing ffmpeg binary are not mapped to a code.

The payload gains optional `decode` (container, codec, sample rate, probe and decoded durations, duration source, audio
stream count) and `channels` (count, layout, active channels counted from 1, mode, per channel RMS and peak) objects,
and `loudness.basis`. `ffprobe` stays the probe of the original file. Old payloads still load.

The app's own video extract (`extract.ts`) is removed; the engine decode covers video containers.

### 4. Why scan then decode

Keeping every channel in the scratch file, as #1866 first suggested, writes 16.6 GB for 3 hours of 8 channel float
audio. Scanning first costs a second pass over the source but keeps the scratch file to the channels that are graded.

## Consequences

Positive:

- A file is identified by its content, and every measurement reads the same decoded audio.
- A file with one live channel among many is graded on that channel at its real level, wherever it sits in the layout.
- A failed or partial decode stops the analysis with a reason instead of producing a grade from bad numbers.

Negative and accepted:

- Long compressed files decode twice (scan and decode), roughly doubling decode time.
- Scratch space is needed: about 4.2 GB for 3 hours of stereo float audio.
- A silent file that used to get a grade now gets `no_active_channels`.
- sox still runs in this change, on the scratch WAV. A later change replaces it.
- Stage timeouts other than the new decode passes are unchanged until the streaming spectrum change extends
  `timeoutMsFor`.

## References

- [Issue #1866](https://github.com/on-par/sound-buddy/issues/1866)
- [Issue #1867](https://github.com/on-par/sound-buddy/issues/1867)
- Umbrella [issue #1873](https://github.com/on-par/sound-buddy/issues/1873)
- `packages/audio-engine/src/analyze/decode.ts`, `channel-activity.ts`, `errors.ts`, `orchestrate.ts`
- `packages/shared/src/analysis-payload.ts`
