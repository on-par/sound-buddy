// Shared CSP check: the site's script-src is 'self' (site/public/_headers),
// so any <script> tag without a src= attribute would be silently blocked at
// runtime. check-headers.mjs runs this over every HTML file in dist/.
const INLINE_SCRIPT_RE = /<script\b(?![^>]*\bsrc=)[^>]*>/i;

export function hasInlineScript(html) {
  return INLINE_SCRIPT_RE.test(html);
}
