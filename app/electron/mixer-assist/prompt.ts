// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import type {
  MixerAssistChannelContext,
  MixerAssistChannelFeature,
  MixerAssistDynamicsContext,
  MixerAssistFeatureLabel,
  MixerAssistFeatureSummary,
  MixerAssistIssueContext,
  MixerAssistListenFeature,
  MixerAssistListenRole,
  MixerAssistRequest,
} from '../ipc/api';

export const MAX_PROMPT_CHARS = 6000;
export const MAX_QUESTION_CHARS = 500;
export const MAX_CONTEXT_CHANNELS = 8;
export const MAX_CHANNEL_NAME_CHARS = 16;
export const MAX_DIAGNOSIS_CHARS = 240;
export const MAX_ISSUE_KEY_CHARS = 64;
export const MAX_ANSWER_CHARS = 2000;
export const MAX_SUMMARY_ENTRIES = 8;
export const SUMMARY_HEADER = 'Derived features (computed on this Mac, no audio):';
export const SUMMARY_GR_LINE = '- Compressor gain reduction is unavailable on this console build and must not be inferred from these numbers.';
export const LABELS_HEADER = 'Rule-based labels (provisional thresholds from synthetic clips, low confidence):';
export const COMPRESSION_FIRST_LINE = 'Harsh on a low-crest signal is often a side effect of over-compression: check the compressor before EQ.';
const MAX_CHANNEL_NUMBER = 64;
const LEVEL_RANGE_DB = { min: -200, max: 20 } as const;
const GR_RANGE_DB = { min: 0, max: 100 } as const;
const THRESHOLD_RANGE_DB = { min: -100, max: 20 } as const;
const RATIO_RANGE = { min: 1, max: 100 } as const;
const MAX_LISTEN_POSITION = 63;
const PEAK_AVG_RANGE_DB = { min: 0, max: 100 } as const;
const CREST_RANGE_DB = { min: 0, max: 100 } as const;
const PEAK_TO_LOUDNESS_RANGE_DB = { min: -100, max: 100 } as const;
const LOUDNESS_RANGE_RANGE_DB = { min: 0, max: 100 } as const;
const FLATNESS_RANGE = { min: 0, max: 1 } as const;
const BAND_RATIO_RANGE_DB = { min: -120, max: 120 } as const;
const TRANSIENT_RANGE_PER_SEC = { min: 0, max: 1000 } as const;
const FLATNESS_DECIMALS = 2;
const MIN_SUMMARY_LINES = 2;
const CHANNEL_DIGITS = 2;
const ISSUE_KINDS: ReadonlySet<string> = new Set(['clipping', 'over-compression', 'feedback-risk', 'harsh']);
const FEATURE_ONLY_KINDS: ReadonlySet<string> = new Set(['harsh']);
const LISTEN_SOURCES: ReadonlySet<string> = new Set(['main', 'room']);
const LABEL_KINDS: ReadonlySet<string> = new Set(['over-compressed', 'harsh', 'harsh-from-over-compression']);
const LISTEN_ROLES: ReadonlySet<string> = new Set(['speech', 'music']);
const LABEL_TEXT: Record<MixerAssistFeatureLabel['label'], string> = {
  'over-compressed': 'over-compressed',
  harsh: 'harsh',
  'harsh-from-over-compression': 'harsh, possibly from over-compression',
};
const CONFIDENCES: ReadonlySet<string> = new Set(['low', 'medium', 'high']);
const SEVERITIES: ReadonlySet<string> = new Set(['issue', 'check', 'info']);
const SEVERITY_LABELS: Record<MixerAssistIssueContext['severity'], string> = { issue: 'Issue', check: 'Check', info: 'Info' };
const ELLIPSIS = '…';
const FIRST_PRINTABLE_CODE = 0x20;
const DELETE_CODE = 0x7f;

export const ASSIST_SYSTEM_PROMPT = [
  'You are helping a volunteer church sound engineer during a live service.',
  'You only see the console readings below. You cannot hear the room and you cannot change the console.',
  'Answer in plain text with no markdown, in at most four short sentences.',
  'Say what to check or try on the desk. Never claim that a change was made.',
].join(' ');

function cleanText(v: unknown, maxLen: number): string | null {
  if (typeof v !== 'string') return null;
  const printable = [...v.replace(/[\r\n\t]/g, ' ')]
    .filter((ch) => ch.charCodeAt(0) >= FIRST_PRINTABLE_CODE && ch.charCodeAt(0) !== DELETE_CODE)
    .join('');
  const cleaned = printable.replace(/\s+/g, ' ').trim();
  return cleaned === '' ? null : cleaned.slice(0, maxLen);
}

function inRange(v: unknown, range: { min: number; max: number }): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= range.min && v <= range.max ? v : null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function channelNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_CHANNEL_NUMBER ? v : null;
}

function parseDynamics(v: unknown): MixerAssistDynamicsContext | null {
  if (!isRecord(v) || typeof v.on !== 'boolean') return null;
  const thresholdDb = inRange(v.thresholdDb, THRESHOLD_RANGE_DB);
  const ratio = inRange(v.ratio, RATIO_RANGE);
  return thresholdDb === null || ratio === null ? null : { on: v.on, thresholdDb, ratio };
}

function parseChannel(v: unknown): MixerAssistChannelContext | null {
  if (!isRecord(v)) return null;
  const channel = channelNumber(v.channel);
  if (channel === null) return null;
  return {
    channel,
    name: cleanText(v.name, MAX_CHANNEL_NAME_CHARS) ?? '',
    faderDb: inRange(v.faderDb, LEVEL_RANGE_DB),
    levelDbfs: inRange(v.levelDbfs, LEVEL_RANGE_DB),
    gainReductionDb: inRange(v.gainReductionDb, GR_RANGE_DB),
    dynamics: parseDynamics(v.dynamics),
    diagnosis: cleanText(v.diagnosis, MAX_DIAGNOSIS_CHARS),
  };
}

function parseChannels(v: unknown): MixerAssistChannelContext[] {
  if (!Array.isArray(v)) return [];
  return v
    .map(parseChannel)
    .filter((c): c is MixerAssistChannelContext => c !== null)
    .slice(0, MAX_CONTEXT_CHANNELS);
}

function parseIssue(v: unknown, features: boolean): MixerAssistIssueContext | null {
  if (!isRecord(v) || typeof v.kind !== 'string' || !ISSUE_KINDS.has(v.kind) || typeof v.severity !== 'string' || !SEVERITIES.has(v.severity)) {
    return null;
  }
  if (!features && FEATURE_ONLY_KINDS.has(v.kind)) return null;
  return {
    key: cleanText(v.key, MAX_ISSUE_KEY_CHARS) ?? '',
    kind: v.kind as MixerAssistIssueContext['kind'],
    severity: v.severity as MixerAssistIssueContext['severity'],
    channel: channelNumber(v.channel),
    diagnosis: cleanText(v.diagnosis, MAX_DIAGNOSIS_CHARS) ?? '',
  };
}

function parseList<T>(v: unknown, parse: (entry: unknown) => T | null): T[] {
  if (!Array.isArray(v)) return [];
  return v
    .map(parse)
    .filter((entry): entry is T => entry !== null)
    .slice(0, MAX_SUMMARY_ENTRIES);
}

function parseChannelFeature(v: unknown): MixerAssistChannelFeature | null {
  if (!isRecord(v)) return null;
  const channel = channelNumber(v.channel);
  return channel === null ? null : { channel, peakToAverageDb: inRange(v.peakToAverageDb, PEAK_AVG_RANGE_DB) };
}

function listenPosition(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_LISTEN_POSITION ? v : null;
}

function listenSource(v: unknown): MixerAssistListenFeature['source'] | null {
  return typeof v === 'string' && LISTEN_SOURCES.has(v) ? (v as MixerAssistListenFeature['source']) : null;
}

function listenRole(v: unknown): MixerAssistListenRole | null {
  return typeof v === 'string' && LISTEN_ROLES.has(v) ? (v as MixerAssistListenRole) : null;
}

function parseListenFeature(v: unknown): MixerAssistListenFeature | null {
  if (!isRecord(v)) return null;
  const source = listenSource(v.source);
  const position = listenPosition(v.position);
  if (source === null || position === null) return null;
  return {
    source,
    position,
    role: source === 'main' ? listenRole(v.role) : null,
    crestDb: inRange(v.crestDb, CREST_RANGE_DB),
    psrDb: inRange(v.psrDb, PEAK_TO_LOUDNESS_RANGE_DB),
    plrDb: inRange(v.plrDb, PEAK_TO_LOUDNESS_RANGE_DB),
    lraDb: inRange(v.lraDb, LOUDNESS_RANGE_RANGE_DB),
    spectralFlatness: inRange(v.spectralFlatness, FLATNESS_RANGE),
    presenceToBodyDb: inRange(v.presenceToBodyDb, BAND_RATIO_RANGE_DB),
    lowToBodyDb: inRange(v.lowToBodyDb, BAND_RATIO_RANGE_DB),
    mudToBodyDb: inRange(v.mudToBodyDb, BAND_RATIO_RANGE_DB),
    transientDensityPerSec: inRange(v.transientDensityPerSec, TRANSIENT_RANGE_PER_SEC),
  };
}

function parseLabel(v: unknown): MixerAssistFeatureLabel | null {
  if (!isRecord(v) || typeof v.label !== 'string' || !LABEL_KINDS.has(v.label) || typeof v.confidence !== 'string' || !CONFIDENCES.has(v.confidence)) {
    return null;
  }
  const channel = channelNumber(v.channel);
  const source = listenSource(v.source);
  const position = listenPosition(v.position);
  const role = listenRole(v.role);
  const fields: Array<[unknown, unknown]> = [
    [v.channel, channel],
    [v.source, source],
    [v.position, position],
    [v.role, role],
  ];
  if (fields.some(([raw, parsed]) => raw !== null && raw !== undefined && parsed === null)) return null;
  return { channel, source, position, role, label: v.label as MixerAssistFeatureLabel['label'], confidence: v.confidence as MixerAssistFeatureLabel['confidence'] };
}

function parseSummary(v: unknown): MixerAssistFeatureSummary | null {
  if (!isRecord(v)) return null;
  const summary = { channels: parseList(v.channels, parseChannelFeature), listen: parseList(v.listen, parseListenFeature), labels: parseList(v.labels, parseLabel) };
  return summary.channels.length + summary.listen.length + summary.labels.length === 0 ? null : summary;
}

export function parseAssistRequest(raw: unknown, features = false): MixerAssistRequest | null {
  if (!isRecord(raw)) return null;
  const channels = parseChannels(raw.channels);
  const summary = features ? parseSummary(raw.summary) : null;
  const extra = summary === null ? {} : { summary };
  if (raw.trigger === 'question') {
    const question = cleanText(raw.question, MAX_QUESTION_CHARS);
    return question === null ? null : { trigger: 'question', question, channels, ...extra };
  }
  if (raw.trigger === 'anomaly') {
    const issue = parseIssue(raw.issue, features);
    return issue === null ? null : { trigger: 'anomaly', issue, sermonQuiet: raw.sermonQuiet === true, channels, ...extra };
  }
  return null;
}

function channelTag(channel: number): string {
  return `Ch ${String(channel).padStart(CHANNEL_DIGITS, '0')}`;
}

function db(v: number | null, unit: string): string {
  return v === null ? 'unavailable' : `${v.toFixed(1)} ${unit}`;
}

function dynamicsText(d: MixerAssistDynamicsContext | null): string {
  if (d === null) return 'dynamics not read';
  if (!d.on) return 'compressor off';
  return `compressor on, threshold ${d.thresholdDb.toFixed(1)} dB, ratio ${d.ratio.toFixed(1)}:1`;
}

function channelLine(c: MixerAssistChannelContext): string {
  const reading = [
    `fader ${db(c.faderDb, 'dB')}`,
    `input peak ${db(c.levelDbfs, 'dBFS')}`,
    `compressor gain reduction ${db(c.gainReductionDb, 'dB')}`,
    dynamicsText(c.dynamics),
  ].join(', ');
  const note = c.diagnosis === null ? '' : ` Rule note: ${c.diagnosis}`;
  return `- ${channelTag(c.channel)} "${c.name}": ${reading}.${note}`;
}

function listenTag(source: MixerAssistListenFeature['source'], position: number): string {
  return source === 'main' ? `Capture input ${position + 1}` : `Room mic (input ${position + 1})`;
}

function roleTag(role: MixerAssistListenRole | null): string {
  return role === null ? '(role unknown)' : `(${role} role)`;
}

function labelTag(l: MixerAssistFeatureLabel): string {
  if (l.source !== null && l.position !== null) return listenTag(l.source, l.position);
  return l.channel === null ? 'Input not identified' : channelTag(l.channel);
}

function labelLine(l: MixerAssistFeatureLabel): string {
  return `- ${labelTag(l)} ${roleTag(l.role)}: ${LABEL_TEXT[l.label]}, ${l.confidence} confidence`;
}

function labelLines(labels: readonly MixerAssistFeatureLabel[]): string[] {
  if (labels.length === 0) return [];
  const compressionFirst = labels.some((l) => l.label === 'harsh-from-over-compression') ? [COMPRESSION_FIRST_LINE] : [];
  return [LABELS_HEADER, ...labels.map(labelLine), ...compressionFirst];
}

function channelFeatureLine(c: MixerAssistChannelFeature): string {
  return `- ${channelTag(c.channel)} input meter peak-to-average: ${db(c.peakToAverageDb, 'dB')} (from input meters, not gain reduction)`;
}

function listenLine(l: MixerAssistListenFeature): string {
  const reading = [
    `crest ${db(l.crestDb, 'dB')}`,
    `PSR ${db(l.psrDb, 'dB')}`,
    `PLR ${db(l.plrDb, 'dB')}`,
    `loudness range ${db(l.lraDb, 'dB')}`,
    `spectral flatness ${l.spectralFlatness === null ? 'unavailable' : l.spectralFlatness.toFixed(FLATNESS_DECIMALS)}`,
    `presence vs body ${db(l.presenceToBodyDb, 'dB')}`,
    `low vs body ${db(l.lowToBodyDb, 'dB')}`,
    `mud vs body ${db(l.mudToBodyDb, 'dB')}`,
    `transients ${db(l.transientDensityPerSec, 'per second')}`,
  ].join(', ');
  return `- ${listenTag(l.source, l.position)} ${roleTag(l.role)}: ${reading}`;
}

function summaryLines(summary: MixerAssistFeatureSummary): string[] {
  return [SUMMARY_HEADER, SUMMARY_GR_LINE, ...labelLines(summary.labels), ...summary.channels.map(channelFeatureLine), ...summary.listen.map(listenLine)];
}

function fitLines(lines: readonly string[], room: number): string[] {
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    used += line.length + 1;
    if (used > room) break;
    kept.push(line);
  }
  if (kept.at(-1) === LABELS_HEADER) kept.pop();
  return kept.length < MIN_SUMMARY_LINES ? [] : kept;
}

export function buildPrompt(request: MixerAssistRequest): { system: string; user: string; combined: string } {
  const head: string[] = ['Console readings (read only, from an X32/M32):'];
  head.push(...(request.channels.length === 0 ? ['No channel readings were included.'] : request.channels.map(channelLine)));
  const tail: string[] = [];
  if (request.trigger === 'anomaly') {
    const where = request.issue.channel === null ? 'in the room' : `on ${channelTag(request.issue.channel)}`;
    tail.push(`Rule alert (${SEVERITY_LABELS[request.issue.severity]}): ${request.issue.kind} ${where} — ${request.issue.diagnosis}`);
    tail.push('Explain in plain words what this likely means and the first thing to check.');
  } else {
    tail.push(`Operator question: ${request.question}`);
  }
  const base = `${ASSIST_SYSTEM_PROMPT}\n\n${[...head, ...tail].join('\n')}`;
  const summary = request.summary === undefined ? [] : fitLines(summaryLines(request.summary), MAX_PROMPT_CHARS - base.length);
  const user = [...head, ...summary, ...tail].join('\n');
  const combined = `${ASSIST_SYSTEM_PROMPT}\n\n${user}`.slice(0, MAX_PROMPT_CHARS);
  return { system: ASSIST_SYSTEM_PROMPT, user, combined };
}

export function capAnswer(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > MAX_ANSWER_CHARS ? `${trimmed.slice(0, MAX_ANSWER_CHARS)}${ELLIPSIS}` : trimmed;
}
