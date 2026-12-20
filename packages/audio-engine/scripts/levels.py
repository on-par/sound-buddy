#!/usr/bin/env python3

import json
import os
import sys

import numpy as np

try:
    import soundfile as sf
except ImportError:
    print(json.dumps({"error": "soundfile not installed. Run: pip install -r packages/audio-engine/scripts/requirements.txt"}))
    sys.exit(1)

CLIP_THRESHOLD = 0.999
WORST_LIMIT = 20
DEFAULT_BLOCK_FRAMES = 262144
MS_PER_SECOND = 1000.0


def clip_runs(mask):
    edges = np.flatnonzero(np.diff(np.concatenate(([0], mask.astype(np.int8), [0]))))
    return edges[0::2], edges[1::2] - edges[0::2]


class ClipCounter:
    def __init__(self):
        self.events = 0
        self.longest = 0
        self.total = 0
        self.worst_starts = np.zeros(0, dtype=np.int64)
        self.worst_lengths = np.zeros(0, dtype=np.int64)
        self.open = None

    def add(self, starts, lengths):
        if lengths.size == 0:
            return
        self.events += int(lengths.size)
        self.total += int(lengths.sum())
        self.longest = max(self.longest, int(lengths.max()))
        starts = np.concatenate((self.worst_starts, starts.astype(np.int64)))
        lengths = np.concatenate((self.worst_lengths, lengths.astype(np.int64)))
        keep = np.lexsort((starts, -lengths))[:WORST_LIMIT]
        self.worst_starts, self.worst_lengths = starts[keep], lengths[keep]

    def close(self):
        if self.open is not None:
            self.add(np.array([self.open[0]]), np.array([self.open[1]]))
            self.open = None

    def feed(self, mask, offset):
        starts, lengths = clip_runs(mask)
        if self.open is not None:
            if starts.size and starts[0] == 0:
                self.open[1] += int(lengths[0])
                if lengths[0] < mask.size:
                    self.close()
                starts, lengths = starts[1:], lengths[1:]
            else:
                self.close()
        if starts.size and starts[-1] + lengths[-1] == mask.size:
            self.open = [offset + int(starts[-1]), int(lengths[-1])]
            starts, lengths = starts[:-1], lengths[:-1]
        self.add(offset + starts, lengths)


def clip_summary(path, block_frames):
    counter = ClipCounter()
    with sf.SoundFile(path) as f:
        rate = f.samplerate
        frames = 0
        for block in f.blocks(blocksize=block_frames, dtype="float32", always_2d=True):
            counter.feed(np.any(np.abs(block) >= CLIP_THRESHOLD, axis=1), frames)
            frames += block.shape[0]
    counter.close()
    return summarize_clips(counter, rate, frames)


def summarize_clips(counter, rate, frames):
    ms = lambda n: n * MS_PER_SECOND / rate
    order = np.argsort(counter.worst_starts, kind="stable")
    return {
        "threshold": CLIP_THRESHOLD,
        "events": counter.events,
        "longestRunSamples": counter.longest,
        "longestRunMs": ms(counter.longest),
        "totalClippedSamples": counter.total,
        "totalClippedMs": ms(counter.total),
        "worst": [
            {"t": int(counter.worst_starts[i]) / rate, "samples": int(counter.worst_lengths[i])}
            for i in order
        ],
        "sampleRate": rate,
        "frames": frames,
        "durationSeconds": frames / rate,
    }


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "Usage: levels.py <wav_path>"}))
        sys.exit(1)
    block_frames = int(os.environ.get("SB_LEVELS_BLOCK_FRAMES", DEFAULT_BLOCK_FRAMES))
    try:
        result = clip_summary(sys.argv[1], block_frames)
    except Exception as exc:
        print(json.dumps({"error": f"Could not read the decoded audio: {exc}"}))
        sys.exit(1)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
