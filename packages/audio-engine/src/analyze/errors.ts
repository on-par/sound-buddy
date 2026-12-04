export const ANALYSIS_ERROR_CODES = [
  "no_audio_stream",
  "no_active_channels",
  "decode_failed",
  "duration_mismatch",
  "insufficient_scratch_space",
] as const;

export type AnalysisErrorCode = (typeof ANALYSIS_ERROR_CODES)[number];

export const ANALYSIS_ERROR_MESSAGES: Record<AnalysisErrorCode, string> = {
  no_active_channels: "None of the channels in this file has audio, so there is nothing to grade.",
  no_audio_stream: "Sound Buddy could not find any audio in this file.",
  decode_failed: "Sound Buddy could not read the audio in this file. Try exporting it again as a WAV file.",
  duration_mismatch: "Sound Buddy could only read part of this file, so it did not grade it. Try exporting the recording again.",
  insufficient_scratch_space: "There is not enough free disk space to analyze this file. Free up some space and try again.",
};

export interface AnalysisErrorDetails {
  expectedSeconds?: number;
  decodedSeconds?: number;
  requiredBytes?: number;
  availableBytes?: number;
}

export class AnalysisError extends Error {
  readonly code: AnalysisErrorCode;
  readonly details: AnalysisErrorDetails;

  constructor(code: AnalysisErrorCode, details: AnalysisErrorDetails = {}, options?: ErrorOptions) {
    super(ANALYSIS_ERROR_MESSAGES[code], options);
    this.name = "AnalysisError";
    this.code = code;
    this.details = details;
  }
}

export function isAnalysisError(err: unknown): err is AnalysisError {
  if (err instanceof AnalysisError) return true;
  const e = err as { name?: unknown; code?: unknown } | null;
  return (
    typeof e === "object" &&
    e !== null &&
    e.name === "AnalysisError" &&
    (ANALYSIS_ERROR_CODES as readonly unknown[]).includes(e.code)
  );
}
