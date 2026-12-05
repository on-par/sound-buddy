// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// #1897: the one way a file that was not used, or did not finish analysis,
// becomes a message beside the dropzone. Names the file, never its folder.

import { ACCEPTED_EXTENSIONS, fileNameOf, isAcceptedFile } from '../../electron/audio-types';

const ACCEPTED_LIST = ACCEPTED_EXTENSIONS.join(', ');

export function rejectedFileNotice(filePath: string | null): string | null {
  if (filePath === null) return `Sound Buddy did not get a file from that drop. It can analyze ${ACCEPTED_LIST}.`;
  if (isAcceptedFile(filePath)) return null;
  return `Sound Buddy did not use ${fileNameOf(filePath)}. It can analyze ${ACCEPTED_LIST}.`;
}

// A coded failure carries the engine's own user message (audio-engine
// errors.ts); anything else is raw tool output, kept in the log only.
export function analysisFailureNotice(filePath: string, failure: { error?: string; code?: string }): string {
  if (failure.code && failure.error) return failure.error;
  return `Sound Buddy could not analyze ${fileNameOf(filePath)}. Check that the file plays on this Mac, then try again.`;
}
