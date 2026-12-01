import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export type WavSampleFormat = "f32" | "s16";

const UINT32_RANGE = 4294967296;
const MULBERRY_INCREMENT = 0x6d2b79f5;
const PINK_FILTER_GAIN = 0.11;
const PINK_POLES = [0.99886, 0.99332, 0.969, 0.8665, 0.55, -0.7616];
const PINK_GAINS = [0.0555179, 0.0750759, 0.153852, 0.3104856, 0.5329522, -0.016898];
const PINK_DIRECT_GAIN = 0.5362;
const PINK_DELAY_GAIN = 0.115926;
const S16_FULL_SCALE = 32767;
const RIFF_HEADER_BYTES = 44;
const FMT_CHUNK_BYTES = 16;
const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_IEEE_FLOAT = 3;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;
const FMT_EXTENSIBLE_CHUNK_BYTES = 40;
const FMT_EXTENSION_BYTES = 22;
const KSDATAFORMAT_GUID_TAIL = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71]);
export const CHANNEL_MASK_7_1 = 0x63f;
const BITS_PER_BYTE = 8;
const BYTES_F32 = 4;
const BYTES_S16 = 2;

export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + MULBERRY_INCREMENT) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / UINT32_RANGE;
  };
}

export function whiteNoise(frames: number, seed: number): Float32Array {
  const next = seededRandom(seed);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) out[i] = next() * 2 - 1;
  return out;
}

export function pinkNoise(frames: number, seed: number): Float32Array {
  const white = whiteNoise(frames, seed);
  const out = new Float32Array(frames);
  const state = PINK_POLES.map(() => 0);
  let delayed = 0;
  for (let i = 0; i < frames; i++) {
    const w = white[i];
    let acc = 0;
    for (let k = 0; k < PINK_POLES.length; k++) {
      state[k] = PINK_POLES[k] * state[k] + w * PINK_GAINS[k];
      acc += state[k];
    }
    out[i] = (acc + delayed + w * PINK_DIRECT_GAIN) * PINK_FILTER_GAIN;
    delayed = w * PINK_DELAY_GAIN;
  }
  return out;
}

export function sine(frames: number, frequencyHz: number, sampleRate: number, amplitude: number): Float32Array {
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) out[i] = amplitude * Math.sin((2 * Math.PI * frequencyHz * i) / sampleRate);
  return out;
}

export function silence(frames: number): Float32Array {
  return new Float32Array(frames);
}

export function rmsDbfs(samples: Float32Array): number {
  let sum = 0;
  for (const s of samples) sum += s * s;
  return samples.length === 0 || sum === 0 ? -Infinity : 10 * Math.log10(sum / samples.length);
}

export function peakDbfs(samples: Float32Array): number {
  let peak = 0;
  for (const s of samples) peak = Math.max(peak, Math.abs(s));
  return peak === 0 ? -Infinity : 20 * Math.log10(peak);
}

export function scaleToRmsDbfs(samples: Float32Array, targetDbfs: number): Float32Array {
  const gain = 10 ** ((targetDbfs - rmsDbfs(samples)) / 20);
  return samples.map((s) => s * gain);
}

export function insertFullScaleRun(samples: Float32Array, start: number, length: number): Float32Array {
  const out = Float32Array.from(samples);
  out.fill(1, start, Math.min(out.length, start + length));
  return out;
}

export function encodeWav(
  channels: Float32Array[],
  sampleRate: number,
  format: WavSampleFormat = "f32",
  channelMask?: number,
): Buffer {
  if (channels.length === 0) throw new Error("encodeWav needs at least one channel");
  const frames = channels[0].length;
  if (channels.some((c) => c.length !== frames)) throw new Error("encodeWav needs channels of equal length");
  const bytesPerSample = format === "f32" ? BYTES_F32 : BYTES_S16;
  const blockAlign = channels.length * bytesPerSample;
  const dataBytes = frames * blockAlign;
  const formatTag = format === "f32" ? WAVE_FORMAT_IEEE_FLOAT : WAVE_FORMAT_PCM;
  const extensible = channelMask !== undefined;
  const fmtBytes = extensible ? FMT_EXTENSIBLE_CHUNK_BYTES : FMT_CHUNK_BYTES;
  const headerBytes = RIFF_HEADER_BYTES - FMT_CHUNK_BYTES + fmtBytes;
  const buf = Buffer.alloc(headerBytes + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(headerBytes - 8 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(fmtBytes, 16);
  buf.writeUInt16LE(extensible ? WAVE_FORMAT_EXTENSIBLE : formatTag, 20);
  buf.writeUInt16LE(channels.length, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * blockAlign, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bytesPerSample * BITS_PER_BYTE, 34);
  if (extensible) {
    buf.writeUInt16LE(FMT_EXTENSION_BYTES, 36);
    buf.writeUInt16LE(bytesPerSample * BITS_PER_BYTE, 38);
    buf.writeUInt32LE(channelMask, 40);
    buf.writeUInt16LE(formatTag, 44);
    KSDATAFORMAT_GUID_TAIL.copy(buf, 46);
  }
  buf.write("data", headerBytes - 8, "ascii");
  buf.writeUInt32LE(dataBytes, headerBytes - 4);
  let offset = headerBytes;
  for (let i = 0; i < frames; i++) {
    for (const channel of channels) {
      const s = channel[i];
      if (format === "f32") {
        buf.writeFloatLE(s, offset);
      } else {
        buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s)) * S16_FULL_SCALE), offset);
      }
      offset += bytesPerSample;
    }
  }
  return buf;
}

export async function writeWav(
  path: string,
  channels: Float32Array[],
  sampleRate: number,
  format: WavSampleFormat = "f32",
  channelMask?: number,
): Promise<string> {
  await writeFile(path, encodeWav(channels, sampleRate, format, channelMask));
  return path;
}

export function toolAvailable(cmd: string, args: string[]): boolean {
  const r = spawnSync(cmd, args, { stdio: "ignore" });
  return !r.error && (r.status === 0 || r.status === null);
}

export function ffmpegHasEncoder(name: string, bin = "ffmpeg"): boolean {
  const r = spawnSync(bin, ["-hide_banner", "-encoders"], { encoding: "utf8" });
  if (r.error || r.status !== 0) return false;
  return r.stdout.split("\n").some((line) => line.trim().split(/\s+/)[1] === name);
}

export function mediaToolsRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SB_REQUIRE_MEDIA_TOOLS === "1";
}

export function skipWithoutTool(available: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  return !available && !mediaToolsRequired(env);
}

export function spectrumPython(repoRoot: string, candidates: string[] = [join(repoRoot, ".venv", "bin", "python3"), "python3"]): string | null {
  for (const cand of candidates) {
    if (cand.includes("/") && !existsSync(cand)) continue;
    if (toolAvailable(cand, ["-c", "import numpy, soundfile"])) return cand;
  }
  return null;
}
