// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// #1897: says why a dropped or picked file was not used, under each audio
// dropzone. The Report Card already shows analysis errors in its spectrum
// panel; Analyze hides that panel, so it asks for them here too.

import type { JSX } from 'react';
import { useStoreShallow } from './stores/useStoreShallow';
import { useAnalysisStore } from './stores/analysisStore';

export default function FileNotice({ includeAnalysisError }: { includeAnalysisError: boolean }): JSX.Element | null {
  const text = useStoreShallow(useAnalysisStore, (s) =>
    s.fileNotice ?? (includeAnalysisError && s.status === 'error' ? s.analysisError : null));
  if (!text) return null;
  return <p className="dz-notice" role="alert">{text}</p>;
}
