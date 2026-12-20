import { describe, it, expect } from "vitest";
import { CHANNEL_ACTIVITY, parseAstatsChannels, selectChannels, type ChannelLevel } from "./channel-activity.js";

const HOMEBREW_81_STDERR = `Input #0, wav, from '/tmp/scan.wav':
  Metadata:
    encoder         : Lavf62.12.102
  Duration: 00:00:02.00, bitrate: 2304 kb/s
  Stream #0:0: Audio: pcm_s16le ([1][0][0][0] / 0x0001), 48000 Hz, 2.1, s16, 2304 kb/s
Stream mapping:
  Stream #0:0 -> #0:0 (pcm_s16le (native) -> pcm_s16le (native))
Output #0, null, to 'pipe:':
  Metadata:
    encoder         : Lavf62.12.102
  Stream #0:0: Audio: pcm_s16le, 48000 Hz, 2.1, s16, 2304 kb/s
    Metadata:
      encoder         : Lavc62.28.102 pcm_s16le
[Parsed_astats_0 @ 0x7801060900] Channel: 1
[Parsed_astats_0 @ 0x7801060900] Peak level dB: -38.053056
[Parsed_astats_0 @ 0x7801060900] RMS level dB: -41.071631
[Parsed_astats_0 @ 0x7801060900] Channel: 2
[Parsed_astats_0 @ 0x7801060900] Peak level dB: -inf
[Parsed_astats_0 @ 0x7801060900] RMS level dB: -inf
[Parsed_astats_0 @ 0x7801060900] Channel: 3
[Parsed_astats_0 @ 0x7801060900] Peak level dB: -41.120884
[Parsed_astats_0 @ 0x7801060900] RMS level dB: -53.931831
[out#0/null @ 0x7801060180] video:0KiB audio:562KiB subtitle:0KiB other streams:0KiB global headers:0KiB muxing overhead: unknown
size=N/A time=00:00:02.00 bitrate=N/A speed= 753x elapsed=0:00:00.00
`;

const BUNDLED_80_STDERR = `Input #0, wav, from '/tmp/scan.wav':
  Metadata:
    encoder         : Lavf62.12.102
  Duration: 00:00:02.00, bitrate: 2304 kb/s
  Stream #0:0: Audio: pcm_s16le ([1][0][0][0] / 0x0001), 48000 Hz, 2.1, s16, 2304 kb/s
Stream mapping:
  Stream #0:0 -> #0:0 (pcm_s16le (native) -> pcm_s16le (native))
Output #0, null, to 'pipe:':
  Metadata:
    encoder         : Lavf62.3.100
  Stream #0:0: Audio: pcm_s16le, 48000 Hz, 2.1, s16, 2304 kb/s
    Metadata:
      encoder         : Lavc62.11.100 pcm_s16le
[Parsed_astats_0 @ 0x7482c64900] Channel: 1
[Parsed_astats_0 @ 0x7482c64900] Peak level dB: -38.053056
[Parsed_astats_0 @ 0x7482c64900] RMS level dB: -41.071631
[Parsed_astats_0 @ 0x7482c64900] Channel: 2
[Parsed_astats_0 @ 0x7482c64900] Peak level dB: -inf
[Parsed_astats_0 @ 0x7482c64900] RMS level dB: -inf
[Parsed_astats_0 @ 0x7482c64900] Channel: 3
[Parsed_astats_0 @ 0x7482c64900] Peak level dB: -41.120884
[Parsed_astats_0 @ 0x7482c64900] RMS level dB: -53.931831
[out#0/null @ 0x7482c64180] video:0KiB audio:562KiB subtitle:0KiB other streams:0KiB global headers:0KiB muxing overhead: unknown
size=N/A time=00:00:02.00 bitrate=N/A speed= 436x elapsed=0:00:00.00
`;

const EXPECTED_LEVELS: ChannelLevel[] = [
  { index: 1, peakDbfs: -38.053056, rmsDbfs: -41.071631 },
  { index: 2, peakDbfs: -Infinity, rmsDbfs: -Infinity },
  { index: 3, peakDbfs: -41.120884, rmsDbfs: -53.931831 },
];

function level(index: number, rmsDbfs: number, peakDbfs: number): ChannelLevel {
  return { index, rmsDbfs, peakDbfs };
}

describe("parseAstatsChannels", () => {
  it("parses per channel peak and RMS from Homebrew ffmpeg 8.1 stderr, including -inf", () => {
    expect(parseAstatsChannels(HOMEBREW_81_STDERR)).toEqual(EXPECTED_LEVELS);
  });

  it("parses the bundled audio only ffmpeg 8.0 stderr identically", () => {
    expect(parseAstatsChannels(BUNDLED_80_STDERR)).toEqual(EXPECTED_LEVELS);
  });

  it("reads inf and nan tokens and drops a channel missing a value", () => {
    const text = [
      "[Parsed_astats_0 @ 0x1] Channel: 1",
      "[Parsed_astats_0 @ 0x1] Peak level dB: inf",
      "[Parsed_astats_0 @ 0x1] RMS level dB: nan",
      "[Parsed_astats_0 @ 0x1] Channel: 2",
      "[Parsed_astats_0 @ 0x1] Peak level dB: -3.5",
    ].join("\n");
    expect(parseAstatsChannels(text)).toEqual([{ index: 1, peakDbfs: Infinity, rmsDbfs: -Infinity }]);
  });

  it("returns no channels when astats printed nothing", () => {
    expect(parseAstatsChannels("Input #0, wav\nsize=N/A time=00:00:01.00")).toEqual([]);
    expect(parseAstatsChannels("[Parsed_astats_0 @ 0x1] Peak level dB: -3.0")).toEqual([]);
  });
});

describe("selectChannels", () => {
  it("uses the thresholds from one config object", () => {
    expect(CHANNEL_ACTIVITY).toEqual({ silentRmsDbfs: -70, silentPeakDbfs: -60, relativeFloorDb: 40 });
  });

  it("one live channel among exact zeros is mono with its 1 based index", () => {
    const levels = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => (i === 3 ? level(i, -20, -8) : level(i, -Infinity, -Infinity)));
    const sel = selectChannels(levels);
    expect(sel.active).toEqual([3]);
    expect(sel.mode).toBe("mono");
    expect(sel.perChannel.filter((c) => c.active).map((c) => c.index)).toEqual([3]);
    expect(sel.perChannel).toHaveLength(8);
  });

  it("two live channels are a stereo pair in index order", () => {
    const sel = selectChannels([level(5, -22, -9), level(1, -90, -80), level(2, -20, -8)]);
    expect(sel.active).toEqual([2, 5]);
    expect(sel.mode).toBe("stereo");
  });

  it("more than two live channels are multichannel", () => {
    const sel = selectChannels([level(1, -20, -8), level(2, -24, -10), level(3, -26, -12), level(4, -95, -84)]);
    expect(sel.active).toEqual([1, 2, 3]);
    expect(sel.mode).toBe("multichannel");
  });

  it("no live channel is mode none", () => {
    const sel = selectChannels([level(1, -95, -84), level(2, -Infinity, -Infinity)]);
    expect(sel.active).toEqual([]);
    expect(sel.mode).toBe("none");
    expect(selectChannels([]).mode).toBe("none");
  });

  it("absolute rule needs both RMS and peak under their floors", () => {
    expect(selectChannels([level(1, -75, -55)]).active).toEqual([1]);
    expect(selectChannels([level(1, -65, -65)]).active).toEqual([1]);
    expect(selectChannels([level(1, -75, -65)]).active).toEqual([]);
  });

  it("relative rule marks a noise only channel 45 dB under the loudest as silent", () => {
    const sel = selectChannels([level(1, -20, -6), level(2, -65, -52)]);
    expect(sel.active).toEqual([1]);
    expect(sel.mode).toBe("mono");
    expect(selectChannels([level(1, -20, -6), level(2, -55, -42)]).active).toEqual([1, 2]);
  });

  it("accepts a custom config", () => {
    const sel = selectChannels([level(1, -20, -6), level(2, -45, -30)], { silentRmsDbfs: -70, silentPeakDbfs: -60, relativeFloorDb: 20 });
    expect(sel.active).toEqual([1]);
  });
});
