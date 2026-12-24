/** A color drawn at part strength. */
export interface Tint {
  /** The name of a color in `colors`. */
  base: string;
  opacity: number;
}

export interface TokenSet {
  colors: Record<string, string>;
  tints: Record<string, Tint>;
  /** Role names, each pointing at a color. Apps should prefer these. */
  aliases: Record<string, string>;
  /** Corner sizes, in points or CSS pixels. */
  radii: Record<string, number>;
}

/** The shared look of the Buddy apps. Sound Buddy's Mac app is the reference. */
export const TOKENS: TokenSet = {
  colors: {
    'neutral-1000': '#08090B',
    'neutral-950': '#0B0C0F',
    'neutral-900': '#101217',
    'neutral-850': '#15181E',
    'neutral-800': '#1B1F26',
    'neutral-750': '#22262F',
    'neutral-700': '#2B303A',
    'neutral-600': '#3A404C',
    'neutral-500': '#565D6B',
    'neutral-400': '#7A828F',
    'neutral-300': '#A2AAB6',
    'neutral-200': '#C9CFD8',
    'neutral-100': '#E6E9EE',
    'neutral-50': '#F5F7FA',
    'gold-300': '#F7D97E',
    'gold-400': '#F3CA5E',
    'gold-500': '#EBB93C',
    'gold-600': '#D19E22',
    'gold-700': '#A87C15',
    'text-on-accent': '#1A1500',
    'azure-400': '#6FA8F5',
    'azure-500': '#4C93F0',
    'good-500': '#33B85A',
    'good-text': '#57D77C',
    'check-500': '#E8862E',
    'check-text': '#F2A65A',
    'issue-500': '#E5484D',
    'issue-text': '#F26D71',
    // Sound Buddy's grade B, also the level meter's step between good and caution.
    'grade-b': '#9AD05A',
    // The four bands of the mixer EQ, drawn by Sound Buddy and Booth Buddy.
    // Never gold, green, orange or red: those carry meaning.
    'eq-band-1': '#6FA8F5',
    'eq-band-2': '#64D2C8',
    'eq-band-3': '#C69BFF',
    'eq-band-4': '#F5A3D6',
  },
  tints: {
    'gold-tint': { base: 'gold-500', opacity: 0.14 },
    'gold-tint-soft': { base: 'gold-500', opacity: 0.08 },
    'gold-line': { base: 'gold-500', opacity: 0.45 },
    'good-tint': { base: 'good-500', opacity: 0.15 },
    'check-tint': { base: 'check-500', opacity: 0.15 },
    'check-border': { base: 'check-500', opacity: 0.35 },
    'issue-tint': { base: 'issue-500', opacity: 0.15 },
    'issue-border': { base: 'issue-500', opacity: 0.35 },
  },
  aliases: {
    'bg-app': 'neutral-950',
    'bg-panel': 'neutral-900',
    'bg-panel-2': 'neutral-850',
    surface: 'neutral-800',
    'surface-raised': 'neutral-750',
    'surface-active': 'neutral-700',
    'surface-inset': 'neutral-1000',
    'text-primary': 'neutral-100',
    'text-secondary': 'neutral-300',
    'text-tertiary': 'neutral-400',
    accent: 'gold-500',
    'accent-hover': 'gold-400',
    'accent-text': 'gold-400',
  },
  radii: {
    'radius-xs': 4,
    'radius-sm': 6,
    'radius-md': 8,
    'radius-lg': 12,
    'radius-xl': 16,
    'radius-2xl': 20,
  },
};
