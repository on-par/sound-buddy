import type { SoundcheckRole, SoundcheckRoleProfile } from "./types.js";

/** Guess a role from the console channel name; "other" when nothing matches. */
export function guessSoundcheckRole(_channelName: string): SoundcheckRole {
  throw new Error("guessSoundcheckRole is a contract stub. Build soundcheck/roles.ts before calling it.");
}

export function soundcheckRoleProfile(_role: SoundcheckRole): SoundcheckRoleProfile {
  throw new Error("soundcheckRoleProfile is a contract stub. Build soundcheck/roles.ts before calling it.");
}
