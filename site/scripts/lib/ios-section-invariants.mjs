export const IOS_TESTFLIGHT_LINE = 'on TestFlight, not on the App Store.';

const ALLOWED_FIELDS = new Set(['email', 'churchName']);

const BANNED = [
  { re: /coming\s+soon/i, why: '"coming soon"' },
  { re: /\$/, why: 'a "$" price' },
  { re: /\bPro\b/, why: '"Pro"' },
  { re: /stripe/i, why: 'Stripe', inMarkup: true },
  { re: /(available|launch\w*|arriv\w*|releas\w*|coming|soon|download)\b[^.<]*\b(on|in|to)\s+the\s+App\s+Store/i, why: 'an App Store availability promise' },
  { re: /App\s+Store\b[^.<]*\b(soon|launch\w*|releas\w*|date)\b/i, why: 'an App Store date or launch promise' },
  { re: /\b(January|February|March|April|May|June|July|August|September|October|November|December)\b/, why: 'a date' },
  { re: /\b20\d\d\b/, why: 'a year' },
  { re: /\barm(ed)?\b/i, why: 'an "armed" console feature' },
];

export function extractIosSection(html) {
  const start = html.search(/<section\b[^>]*\bid="ios"/);
  if (start === -1) return null;
  const tagRe = /<\/?section\b[^>]*>/gi;
  tagRe.lastIndex = start;
  let depth = 0;
  let m;
  while ((m = tagRe.exec(html))) {
    depth += m[0].startsWith('</') ? -1 : 1;
    if (depth === 0) return html.slice(start, m.index + m[0].length);
  }
  return html.slice(start);
}

function visibleText(html) {
  return html.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
}

export function checkIosSectionInvariants(html) {
  const sectionHtml = extractIosSection(html);
  if (sectionHtml === null) {
    return ['No <section id="ios"> found — the #ios iPhone/iPad section is missing from the homepage (#1835).'];
  }
  const problems = [];
  const text = visibleText(sectionHtml);
  if (!text.includes(IOS_TESTFLIGHT_LINE)) {
    problems.push(`The #ios section must say "${IOS_TESTFLIGHT_LINE}" (#1835).`);
  }
  for (const { re, why, inMarkup } of BANNED) {
    const hit = (inMarkup ? sectionHtml : text).match(re);
    if (hit) {
      problems.push(`The #ios section contains ${why} ("${hit[0]}") — remove it; iOS gets no price, Pro, Stripe, App Store promise or date (#1835).`);
    }
  }
  const formMatch = sectionHtml.match(/<form\b[^>]*>[\s\S]*?<\/form>/i);
  const formHtml = formMatch?.[0] ?? '';
  if (!/<form\b[^>]*\bdata-notify-form\b/.test(formHtml) || !formHtml.includes('data-notify-status')) {
    problems.push('The #ios section needs the Get notified form with data-notify-form and data-notify-status hooks (#1835).');
  }
  for (const [, name] of formHtml.matchAll(/<(?:input|select|textarea)\b[^>]*\bname="([^"]+)"/gi)) {
    if (!ALLOWED_FIELDS.has(name)) {
      problems.push(`The notify form has a "${name}" field — /api/waitlist only accepts email and churchName (#1835).`);
    }
  }
  if (!formHtml.includes('href="/privacy"')) {
    problems.push('The notify form consent copy must link the privacy policy (href="/privacy").');
  }
  const action = formHtml.match(/<form\b[^>]*\baction="([^"]*)"/i)?.[1];
  if (action !== undefined && /^(https?:)?\/\//i.test(action)) {
    problems.push(`The notify form posts to "${action}" — form-action 'self' blocks off-site targets; keep it same-origin.`);
  }
  return problems;
}
