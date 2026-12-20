import { readFileSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { extractPcmListenFeatures, EMPTY_LISTEN_HISTORY } from "../dist/index.js";

const BLOCK_SECONDS = 1;
const LATENCY_REPS = 3;

export function parseWavPcm16(buffer) {
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("not a RIFF/WAVE file: regenerate the clip with the harness");
  }
  let offset = 12;
  let fmt = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt ") {
      fmt = {
        format: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bits: buffer.readUInt16LE(body + 14),
      };
    } else if (id === "data") {
      if (!fmt || fmt.format !== 1 || fmt.bits !== 16) {
        throw new Error("only 16-bit PCM wav is supported: convert with sox -b 16 -e signed-integer");
      }
      const frames = Math.floor(size / (2 * fmt.channels));
      const samples = new Float64Array(frames);
      for (let i = 0; i < frames; i++) {
        let sum = 0;
        for (let c = 0; c < fmt.channels; c++) sum += buffer.readInt16LE(body + 2 * (i * fmt.channels + c));
        samples[i] = sum / fmt.channels / 32768;
      }
      return { samples, sampleRate: fmt.sampleRate };
    }
    offset = body + size + (size % 2);
  }
  throw new Error("wav has no data chunk: regenerate the clip with the harness");
}

export function chainFeatures(samples, sampleRate) {
  const block = Math.round(BLOCK_SECONDS * sampleRate);
  const out = [];
  let history = EMPTY_LISTEN_HISTORY;
  for (let start = 0; start + block <= samples.length; start += block) {
    const result = extractPcmListenFeatures(samples.subarray(start, start + block), sampleRate, history);
    out.push(result.features);
    history = result.history;
  }
  return out;
}

export function middleBlock(samples, sampleRate) {
  const block = Math.round(BLOCK_SECONDS * sampleRate);
  const start = Math.max(0, Math.floor((samples.length - block) / 2));
  return samples.subarray(start, start + block);
}

function timed(fn) {
  let best = null;
  let value;
  for (let r = 0; r < LATENCY_REPS; r++) {
    const t = performance.now();
    value = fn();
    const ms = performance.now() - t;
    best = best === null ? ms : Math.min(best, ms);
  }
  return { value, ms: best };
}

function main(manifestPath, outPath) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const lines = [];
  for (const clip of manifest.clips) {
    const { samples, sampleRate } = parseWavPcm16(readFileSync(clip.path));
    const chain = timed(() => chainFeatures(samples, sampleRate));
    const one = middleBlock(samples, sampleRate);
    const single = timed(() => extractPcmListenFeatures(one, sampleRate).features);
    const whole = timed(() => extractPcmListenFeatures(samples, sampleRate).features);
    lines.push(
      JSON.stringify({
        id: clip.id,
        chain3: chain.value,
        single1: single.value,
        whole3: whole.value,
        ms: { chain3: chain.ms, single1: single.ms, whole3: whole.ms },
      }),
    );
  }
  writeFileSync(outPath, lines.join("\n") + "\n");
  process.stderr.write(`wrote ${lines.length} rows to ${outPath}\n`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  if (process.argv.length === 3 && process.argv[2] === "--fixture") {
    const fixture = new URL("../test-fixtures/tone.wav", import.meta.url);
    const { samples, sampleRate } = parseWavPcm16(readFileSync(fixture));
    process.stdout.write(JSON.stringify({ sampleRate, n: samples.length, features: extractPcmListenFeatures(samples, sampleRate).features }) + "\n");
  } else if (process.argv.length === 4) {
    main(process.argv[2], process.argv[3]);
  } else {
    process.stderr.write("usage: node spike_1826_dsp_features.mjs MANIFEST.json OUT.ndjson | --fixture\n");
    process.exitCode = 2;
  }
}
