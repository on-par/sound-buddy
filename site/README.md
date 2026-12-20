# Sound Buddy — landing page

Single-page marketing site for Sound Buddy, built with [Astro](https://astro.build)
and deployed to Cloudflare Pages. Dark-first, King Midas gold — matches the app's
design tokens (copied from `app/renderer/index.html` so the page feels like the
product).

## Structure

```
site/
  src/
    layouts/Layout.astro     # <html> shell, fonts, tokens, global base styles
    pages/index.astro        # the single landing page (hero → trust → how → report card → pricing → privacy → sysreq → footer)
    components/ReportCard.astro  # faithful mockup of the app's #report-card (the aha moment)
    styles/tokens.css        # design-system tokens (framework-agnostic — ports to Next.js verbatim)
  public/favicon.svg
  public/_redirects          # deliberate redirects, including /browser → / (301)
  scripts/verify-links.mjs   # post-build smoke + internal-link check (npm run verify)
  astro.config.mjs
```

The report card is static HTML/CSS. This is a marketing site only: Sound Buddy is
apps only (Mac/iOS) and there is no browser version. `/browser` and `/browser/` 301 to
`/` (`public/_redirects`) so old links keep working.

## Develop

```bash
cd site
npm install
npm run dev      # http://localhost:4321
npm run test     # vitest — unit tests for src/lib
npm run build    # → dist/
npm run verify   # astro check + test + build + link smoke
```

## Deploy

Cloudflare Workers Builds (the Cloudflare Git integration) builds and deploys
this site on every push. It's configured in the Cloudflare dashboard — Workers
Builds does **not** read build settings from `wrangler.jsonc`, so the dashboard
config is authoritative:

- **Root directory:** `site`
- **Build command:** `npm ci && npm run build`
- **Deploy command:** `npx wrangler deploy` (reads `site/wrangler.jsonc`)
- **Node version:** 22

`site/wrangler.jsonc` drives only the deploy step (Worker name `sound-buddy`,
static assets from `./dist`, SPA fallback). No GitHub Actions workflow or repo
secrets are involved.

## Porting to a future SaaS-lite

The tokens (`src/styles/tokens.css`) and the report-card markup
(`src/components/ReportCard.astro`) are framework-agnostic. If a SaaS-lite lands in
Next.js later, both port over with minimal change — the design system stays stable.