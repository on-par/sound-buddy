#!/usr/bin/env node
// Positioning-consistency guard (#80, #79). Our brand philosophy lines are locked
// wording, not taglines to paraphrase — Clara owns them. This script is the single
// source of truth for each locked phrase: it asserts the exact string appears
// verbatim on every surface that uses it, and that retired paraphrases don't creep
// back in. Wired into scripts/verify.sh and CI.
import { readFile } from 'node:fs/promises';

const repoRoot = new URL('../', import.meta.url);

// THE locked phrases. Change wording here and nowhere else; every listed surface
// must match verbatim (as a substring — trailing punctuation or an em-dash
// continuation is fine, paraphrasing is not). `forbidden` lists retired
// paraphrases that must not reappear on the named user-facing product surfaces.
// (Internal strategy docs may still discuss a concept in their own words — this
// only guards each phrase's canonical placements.)
const LOCKED = [
  {
    phrase: 'Works with the AI you already have',
    required: [
      'README.md',                  // docs — architecture overview
      // app/renderer/src/SettingsPanel.tsx dropped the AI provider settings pane
      // entirely (#657). The phrase is back in the app through the Mixer assist
      // group in Settings ▸ Console (#1817), which is the required entry below.
      'app/renderer/src/MixerAssistSettings.tsx', // app — Settings ▸ Console ▸ Mixer assist (shown only with the mixer flag)
    ],
    forbidden: [
      { text: 'Works with your existing AI', in: ['site/src/pages/index.astro'] },
    ],
  },
  {
    // Patrick, 12:12 CT Dec 1 2026: state positively that analyzed audio
    // stays on the user's computer. Do not use negative claims such as
    // "never leaves". The old phrase is retired. packaging-copy.ts still
    // keeps "never leaves your machine" off site landing/FAQ copy.
    phrase: 'The audio Sound Buddy analyzes stays on your computer',
    required: [
      'app/renderer/src/settings-help.ts',  // app — usage-signal note copy (#1007 moved the Settings row notes out of SettingsPanel.tsx's JSX into this single-source-of-truth table)
      'README.md',                          // docs — top-level positioning
    ],
    forbidden: [],
  },
  {
    // #91 — Pro/desktop has no usage caps. Sound Buddy is apps only
    // (Mac/iOS) — there is no free web tier — and this line stays scoped to
    // Pro.
    phrase: 'Unlimited recordings. Stored on your machine.',
    required: [
      'site/src/lib/packaging-copy.ts',     // landing — Pro tier feature list (#1527)
      'app/renderer/src/SettingsPanel.tsx', // app — Storage settings tab (#204: index.html's static dialog markup was fully absorbed into this React island)
      'README.md',                          // docs — top-level positioning
    ],
    forbidden: [],
  },
];

const problems = [];

for (const { phrase, required, forbidden } of LOCKED) {
  for (const rel of required) {
    const body = await readFile(new URL(rel, repoRoot), 'utf8').catch(() => null);
    if (body === null) {
      problems.push(`missing surface: ${rel}`);
    } else if (!body.includes(phrase)) {
      problems.push(`${rel}: locked phrase "${phrase}" not found verbatim`);
    }
  }

  for (const { text, in: files } of forbidden) {
    for (const rel of files) {
      const body = await readFile(new URL(rel, repoRoot), 'utf8').catch(() => null);
      if (body !== null && body.includes(text)) {
        problems.push(`${rel}: retired paraphrase "${text}" — use "${phrase}"`);
      }
    }
  }
}

if (problems.length > 0) {
  console.error('✖ positioning check failed:');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

const summary = LOCKED.map((l) => `"${l.phrase}"`).join(', ');
console.log(`✓ positioning consistent — ${summary} verbatim across their surfaces`);
