import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { findGlobalPrivacyClaims } from '../lib/packaging-copy';

const privacySrc = readFileSync(fileURLToPath(new URL('./privacy.astro', import.meta.url)), 'utf8');
const readmeSrc = readFileSync(fileURLToPath(new URL('../../../README.md', import.meta.url)), 'utf8');
const feedbackSrc = readFileSync(fileURLToPath(new URL('../../../app/electron/feedback.ts', import.meta.url)), 'utf8');
const licenseRefreshSrc = readFileSync(fileURLToPath(new URL('../../../app/electron/license-refresh.ts', import.meta.url)), 'utf8');
const autoUpdaterSrc = readFileSync(fileURLToPath(new URL('../../../app/electron/auto-updater.ts', import.meta.url)), 'utf8');
const telemetrySrc = readFileSync(fileURLToPath(new URL('../../../app/electron/telemetry.ts', import.meta.url)), 'utf8');
const settingsSrc = readFileSync(fileURLToPath(new URL('../../../app/electron/settings.ts', import.meta.url)), 'utf8');
const featureFlagsSrc = readFileSync(fileURLToPath(new URL('../../../app/electron/feature-flags.ts', import.meta.url)), 'utf8');
const assistPromptSrc = readFileSync(fileURLToPath(new URL('../../../app/electron/mixer-assist/prompt.ts', import.meta.url)), 'utf8');
const iosInfoPlist = readFileSync(fileURLToPath(new URL('../../../apps/ios/SoundBuddy/Info.plist', import.meta.url)), 'utf8');
const iosRoots = ['../../../apps/ios/SoundBuddy', '../../../apps/ios/SoundBuddyKit/Sources'].map((rel) =>
  fileURLToPath(new URL(rel, import.meta.url)),
);

function swiftSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return swiftSources(full);
    return entry.name.endsWith('.swift') ? [readFileSync(full, 'utf8')] : [];
  });
}

const iosSwift = iosRoots.flatMap(swiftSources).join('\n');
const iosSection = privacySrc.match(/<h2>iPhone and iPad<\/h2>([\s\S]*?)<h2>/)?.[1] ?? '';
const privacyMeta = privacySrc.match(/description="([^"]*)"/)?.[1] ?? '';

describe('privacy page enumerates every outbound path (#1235 AC1)', () => {
  it('names the update check and its releases repo', () => {
    expect(privacySrc).toMatch(/update check/i);
    expect(privacySrc).toContain('sound-buddy-releases');
  });

  it('names license refresh', () => {
    expect(privacySrc).toMatch(/license refresh/i);
  });

  it('names the usage path by its real toggle label', () => {
    expect(privacySrc).toContain('Share anonymous usage counts');
  });

  it('names crash reports by its real toggle label', () => {
    expect(privacySrc).toContain('Send crash reports');
  });

  it('names feedback as user-initiated', () => {
    expect(privacySrc).toMatch(/feedback/i);
  });

  it('states the remaining opt-ins are off by default', () => {
    expect(privacySrc).toMatch(/off by default/i);
  });
});

describe("usage counts match the app's real default and allowlist (v0.9.18)", () => {
  const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
  const eventBlock = telemetrySrc.match(/TELEMETRY_EVENTS = \[([\s\S]*?)\] as const/)?.[1] ?? '';
  const eventCount = (eventBlock.match(/^\s*'[a-z_]+',/gm) ?? []).length;

  it('finds the app allowlist and the page states its exact event count', () => {
    expect(eventCount).toBeGreaterThan(0);
    expect(privacySrc).toMatch(new RegExp(`list of ${NUMBER_WORDS[eventCount]} event names`));
  });

  it('describes usage counts as on by default only while the app default is on', () => {
    const appDefaultOn = /usageSignalEnabled: \{[^}]*default: true,/.test(settingsSrc);
    const usageItem = privacySrc.match(/<li><strong>Share anonymous usage counts<\/strong>[\s\S]*?<\/li>/)?.[0] ?? '';
    expect(appDefaultOn).toBe(true);
    expect(usageItem).toMatch(/on by default/i);
    expect(usageItem).not.toMatch(/off by default/i);
  });
});

describe("privacy page drift-guards against the app's real endpoints (#1235 verification)", () => {
  const ingestUrl = feedbackSrc.match(/DEFAULT_INGEST_URL = '([^']+)'/)?.[1];
  const refreshUrl = licenseRefreshSrc.match(/DEFAULT_REFRESH_URL = '([^']+)'/)?.[1];
  const releasesRepo = autoUpdaterSrc.match(/RELEASES_REPO = '([^']+)'/)?.[1];

  it('finds the ingest URL constant and asserts the page names it', () => {
    expect(ingestUrl).toBeDefined();
    expect(privacySrc).toContain(ingestUrl!);
  });

  it('finds the license refresh URL constant and asserts the page names it', () => {
    expect(refreshUrl).toBeDefined();
    expect(privacySrc).toContain(refreshUrl!);
  });

  it('finds the releases repo constant and asserts the page names it', () => {
    expect(releasesRepo).toBeDefined();
    expect(privacySrc).toContain(releasesRepo!);
  });
});

describe('privacy page keeps the audio claim positive (#1235 AC2, #1834)', () => {
  it('leads with the analyzed-audio callout', () => {
    expect(privacySrc).toContain('The audio Sound Buddy analyzes stays on your computer.');
    expect(privacySrc).not.toContain('The Mac app never sends your audio to us.');
    expect(privacySrc).not.toContain('We never upload, collect, or transmit your audio');
    expect(privacySrc).not.toContain('No audio data leaves your machine.');
    expect(privacySrc).not.toContain('Your audio never leaves your machine');
  });

  it('names the website service instead of claiming we run no servers', () => {
    expect(privacySrc).not.toContain("because we don't run any");
    expect(privacySrc).toMatch(/Our website runs a small\s+service for licenses and the waitlist/);
  });
});

describe('retired false claims are gone (#1235 AC1)', () => {
  it('no longer claims no telemetry from the app', () => {
    expect(privacySrc).not.toContain("We don't collect usage analytics or telemetry from the app");
    expect(privacySrc).not.toContain('The Sound Buddy app itself still sends nothing');
    expect(privacySrc).not.toContain('No telemetry from the app');
  });
});

describe('meta and accounts wording (#1834)', () => {
  it('uses the two-app meta description with no global privacy claim', () => {
    expect(privacyMeta).toBe("What the Sound Buddy Mac app and the iPhone/iPad app send.");
    expect(findGlobalPrivacyClaims(privacyMeta)).toEqual([]);
  });

  it('drops every local-first claim from the page', () => {
    expect(privacySrc).not.toMatch(/local-first/i);
  });

  it('scopes "no account" to the Mac app and offers no browser product or website sign-in', () => {
    expect(privacySrc).not.toContain('There are no accounts to create');
    expect(privacySrc).toContain('The Mac app has no account');
    expect(privacySrc).not.toMatch(/paused|Browser Lite|free account|email (?:me )?a code/i);
    expect(privacySrc).toMatch(/no sign-in/i);
    // No sign-in form, field or link on the policy page itself.
    expect(privacySrc).not.toMatch(/<form\b|type="password"|href="[^"]*(?:login|signin|sign-in|account)[^"]*"/i);
  });
});

describe('Optional assist disclosure (#1834)', () => {
  it('drops the old AI-is-optional / Ollama / API key / AI analyst wording', () => {
    expect(privacySrc).not.toContain('AI is optional');
    expect(privacySrc).not.toMatch(/Ollama|API key|AI analyst/);
    expect(privacySrc).not.toContain('<h2>AI</h2>');
    expect(privacySrc).not.toContain('The Mac app has no AI features turned on.');
  });

  it('every assist flag is off by default in the Mac app', () => {
    expect(featureFlagsSrc).toMatch(/\n\s+mixer: false,/);
    expect(featureFlagsSrc).toMatch(/\n\s+mixerCloudAssistLogin: false,/);
    expect(featureFlagsSrc).toMatch(/\n\s+mixerListen: false,/);
    expect(featureFlagsSrc).toMatch(/\n\s+mixerDynamics: false,/);
    expect(featureFlagsSrc).toMatch(/\n\s+mixerAssistFeatures: false,/);
  });

  it('describes the assist payload the prompt builder actually sends: a text summary of console readings', () => {
    expect(assistPromptSrc).toContain('Console readings (read only, from an X32/M32):');
    expect(assistPromptSrc).toContain('Operator question: ');
    expect(assistPromptSrc).toContain('Derived features (computed on this Mac, no audio):');
    expect(privacySrc).toMatch(/short text summary of\s+console readings/);
    expect(privacySrc).toContain('The audio Sound Buddy analyzes stays on your computer.');
  });
});

describe('iPhone and iPad section matches apps/ios (#1834)', () => {
  it('has an iPhone and iPad section with the on-device line', () => {
    expect(privacySrc).toContain('<h2>iPhone and iPad</h2>');
    expect(privacySrc).toContain('The audio Sound Buddy analyzes stays on this device.');
    expect(privacySrc).not.toMatch(/does not record/);
    expect(privacySrc).not.toMatch(/no tracking/);
    expect(privacySrc).toMatch(/works without a network\s+connection/);
  });

  it('iOS sources make no HTTP requests, so "sends nothing to us" stays true', () => {
    expect(iosSwift.length).toBeGreaterThan(0);
    expect(iosSwift).not.toMatch(/URLSession|URLRequest/);
  });

  it('iOS sources do not write audio to disk', () => {
    expect(iosSwift).not.toMatch(/AVAudioRecorder|AVAudioFile/);
  });

  it('the iOS mic string says analyzed audio stays on this device', () => {
    expect(iosInfoPlist).toContain('The audio Sound Buddy analyzes stays on this device.');
  });

  it('describes no console link in the iPhone and iPad app (removed for 0.9.0)', () => {
    expect(iosSection).not.toMatch(/console|X32|M32|Wi-Fi|local network/i);
    expect(privacySrc).not.toMatch(/changes EQ only when you arm it/);
  });

  it('says Send feedback is an email the person sends, and keeps the TestFlight note', () => {
    expect(iosSection).toMatch(/Send feedback/);
    expect(iosSection).toMatch(/opens a draft in your mail app/);
    expect(iosSection).toMatch(/Nothing is sent unless you send it/);
    expect(iosSection).toMatch(/Apple's TestFlight/);
  });
});

describe('waitlist wording covers the iPhone/iPad notify form (#1834, ahead of #1835)', () => {
  it('names Founding and iPhone/iPad/TestFlight signups', () => {
    expect(privacySrc).toMatch(/for early access or a Founding license, or to hear when the iPhone and\s+iPad app or its TestFlight beta opens/);
  });
});

describe('last-updated date reflects the change (#1235 AC4, #1834)', () => {
  it('bumps the updated date and drops the stale one', () => {
    expect(privacySrc).toContain('updated="December 28, 2026"');
    expect(privacySrc).not.toContain('updated="December 1, 2026"');
    expect(privacySrc).not.toContain('updated="November 30, 2026"');
    expect(privacySrc).not.toContain('updated="November 28, 2026"');
    expect(privacySrc).not.toContain('updated="August 27, 2026"');
  });
});

describe('README makes no unqualified no-telemetry claim (#1235 AC3)', () => {
  it('drops the bare no-telemetry claim but keeps the audio claim', () => {
    expect(readmeSrc).not.toMatch(/no telemetry/i);
    expect(readmeSrc).toContain('The audio Sound Buddy analyzes stays on your computer.');
    expect(readmeSrc).not.toContain('Your audio never leaves your machine.');
  });
});
