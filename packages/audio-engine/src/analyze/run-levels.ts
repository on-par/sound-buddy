import type { ClipSummary } from "../types.js";
import { execFileWithTimeout, LEVELS_TIMEOUT_MS } from "./timeout.js";

export interface RunLevelsOptions {
  scriptPath: string;
  python?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export async function runLevels(filePath: string, opts: RunLevelsOptions): Promise<ClipSummary> {
  const { scriptPath, python = "python3", env, signal } = opts;
  const { stdout } = await execFileWithTimeout(
    python,
    [scriptPath, filePath],
    { encoding: "utf8", env, signal },
    "clip event scan",
    LEVELS_TIMEOUT_MS,
  );
  return JSON.parse(stdout) as ClipSummary;
}
