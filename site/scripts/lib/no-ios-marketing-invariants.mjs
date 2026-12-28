// Until Sound Buddy for iPhone and iPad is in the App Store, the public
// marketing pages say nothing about it: no #ios section, no link to one, no
// Get notified form and no TestFlight mention (2026-12-28, owner decision).
// /privacy and /support still describe the app, because Apple requires a
// privacy policy and a support page for it; they are not checked here.
// Lift this guard in the change that announces the App Store release.

const BANNED = [
  { re: /<[^>]+\bid="ios"/i, why: 'an element with id="ios"' },
  { re: /href="\/?#ios"/i, why: 'a link to the #ios anchor' },
  { re: /\bdata-notify-form\b/i, why: 'the iPhone and iPad notify form' },
  { re: /TestFlight/i, why: 'a TestFlight mention', textOnly: true },
];

function visibleText(html) {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');
}

export function checkNoIosMarketing(html) {
  const text = visibleText(html);
  const problems = [];
  for (const { re, why, textOnly } of BANNED) {
    if (re.test(textOnly ? text : html)) {
      problems.push(`The page contains ${why}. Remove it: the site does not promote the iPhone and iPad app until it is in the App Store.`);
    }
  }
  return problems;
}
