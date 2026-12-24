# Buddy design tokens

One set of colors and corner sizes for Sound Buddy, Booth Buddy and Screen Buddy. Sound Buddy's look is the reference.

| App | How it uses the tokens |
| --- | --- |
| Sound Buddy (Mac) | `app/renderer/src/styles/tokens.css`, checked against this package by its tests |
| Sound Buddy (iPhone and iPad) | `apps/ios/SoundBuddy/Theme.swift`, checked the same way |
| Booth Buddy | a copy of `generated/BuddyTokens.swift` |
| Screen Buddy | a copy of `generated/buddy-tokens.css` |

Each app keeps its own layout and its own special colors, such as Screen Buddy's layers and Sound Buddy's frequency bands.

## Changing a token

1. Edit `src/tokens.ts` and raise `version` in `package.json`.
2. Run `npm run generate -w @sound-buddy/design-tokens`.
3. Update Sound Buddy's own files until `npm test -w @sound-buddy/design-tokens` passes.
4. Copy the generated file into Booth Buddy and Screen Buddy.

The first line of each generated file holds a version and a checksum. Booth Buddy and Screen Buddy check it, so a hand edit there fails.
