// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Every string main shows for a Virtual Soundcheck session. Copy locks: say
// "smart mixing", write plain sentences without hyphens or dashes, and make no
// negative claims. copy.test.ts checks the locks. The armed writer keeps its own
// strings in SOUNDCHECK_WRITE_COPY; those pass through unchanged.

export const SOUNDCHECK_COPY = {
  featureOff: 'Turn on Virtual Soundcheck in Labs settings, then try again.',
  needsLicense: 'Virtual Soundcheck is part of Sound Buddy Pro. Add your license, then try again.',
  needsConsole: 'Connect to the console in the Mixer tab first, then try again.',
  otherConsole: 'The Mixer tab is connected to a different console. Connect to this one, then try again.',
  suggestMode: 'This session is set to suggest. Start a new session in Apply to console mode to send changes.',
  badRequest: 'That request was incomplete. Restart Sound Buddy, then try again.',
  badMapping: 'Match each track to its own channel, then start again.',
  badRecording: 'Sound Buddy needs a complete recording. Choose another one, then try again.',
  shortTrack: 'Choose a recording with at least six seconds of audio, then try again.',
  sessionActive: 'A soundcheck session is already open. Stop it, then start again.',
  needsSession: 'Start a session first, then try again.',
  busy: 'Another soundcheck task is running. Wait for it to finish, then try again.',
  needsTicks: 'Start the measurement mic, then try again.',
  needsMeters: 'Sound Buddy is waiting for the console meters. Check the console in the Mixer tab, then try again.',
  needsTrack: (channel: number) => `Match a track to channel ${channel}, then try again.`,
  needsMapping: (channel: number) => `Confirm which track feeds channel ${channel}, then try again.`,
  needsConfirmedChannel: 'Confirm at least one channel, then try again.',
  muted: (channel: number) => `Channel ${channel} is muted on the console. Open it there, then measure again.`,
  passesDiffer: 'The two measurements were different. Keep the room quiet, then measure again.',
  raiseLevel: 'Raise the playback level so this channel stands clear of the room noise, then measure again for EQ.',
  wrongChannel: (channel: number) =>
    `Channel ${channel} needs a clear signal from its own track. Check the routing and the match, then measure again.`,
  measurementGap: 'The measurement mic paused. Check it, then measure again.',
  micClipping: 'The measurement mic is clipping. Lower its level, then measure again.',
  trackClipping: 'This track is clipping. Lower its level in the recording or choose another one, then measure again.',
  linkLost: 'The console connection dropped. Reconnect, then measure again.',
  deskChanged: 'This channel changed on the console. Measure again to use the new settings.',
  playbackStopped: 'Playback stopped before the measurement was complete. Measure again.',
  foldedOutput: 'Choose an output device with a channel for every track, then measure again.',
  mixerOn: 'Turn off the Session mixer for this recording, then measure again.',
  stoppedEarly: 'The soundcheck stopped early. Check the console and the measurement mic, then try again.',
} as const;
