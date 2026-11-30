import { describe, expect, it } from 'vitest';
import { checkIosSectionInvariants, extractIosSection, IOS_TESTFLIGHT_LINE } from './ios-section-invariants.mjs';

const FORM = `<form class="notify-form" data-notify-form>
  <input id="notify-email" name="email" type="email" required>
  <input id="notify-church" name="churchName" type="text">
  <button type="submit">Get notified</button>
  <p class="waitlist-consent">See our <a href="/privacy">privacy policy</a>.</p>
  <p data-notify-status role="status"></p>
</form>`;

function section(body, form = FORM) {
  return `<section id="ios" class="section ios"><h2>Sound Buddy for iPhone and iPad, ${IOS_TESTFLIGHT_LINE}</h2>${body}${form}</section>`;
}

const GOOD = section('<p>Analyze, Mix and Smart mixing.</p>');

describe('extractIosSection', () => {
  it('returns only the #ios section', () => {
    expect(extractIosSection(`<p>$199 Pro</p>${GOOD}<p>Coming soon.</p>`)).toBe(GOOD);
  });

  it('returns null when there is no #ios section', () => {
    expect(extractIosSection('<section id="pricing"></section>')).toBeNull();
  });

  it('handles a nested section inside #ios', () => {
    const nested = section('<section class="inner">x</section><p>after</p>');
    expect(extractIosSection(`${nested}<p>$9</p>`)).toBe(nested);
  });
});

describe('checkIosSectionInvariants', () => {
  it('passes a clean section with the TestFlight line and the notify form', () => {
    expect(checkIosSectionInvariants(`<main>${GOOD}</main>`)).toEqual([]);
  });

  it('pins the exact TestFlight line', () => {
    expect(IOS_TESTFLIGHT_LINE).toBe('on TestFlight, not on the App Store.');
  });

  it('flags a missing section', () => {
    expect(checkIosSectionInvariants('<main></main>').join(' ')).toMatch(/#ios/);
  });

  it('flags a section without the TestFlight line', () => {
    expect(checkIosSectionInvariants(GOOD.replace(IOS_TESTFLIGHT_LINE, 'in beta.')).join(' ')).toMatch(/TestFlight/);
  });

  it.each([
    ['coming soon', 'Coming soon to iPhone.'],
    ['a price', 'Free, then $4.99.'],
    ['Pro', 'Unlock Pro on iPad.'],
    ['Stripe', '<a href="https://buy.stripe.com/x">Buy</a>'],
    ['an App Store availability promise', 'Available on the App Store next month.'],
    ['an App Store launch promise', 'It will launch in the App Store soon.'],
    ['a download-on-the-App-Store badge', 'Download on the App Store'],
    ['a date', 'Arriving December 2026.'],
    ['a year', 'Due in 2027.'],
    ['an armed console promise', 'Arm the console and Apply changes.'],
  ])('flags %s inside the section', (_label, text) => {
    expect(checkIosSectionInvariants(section(`<p>${text}</p>`))).not.toEqual([]);
  });

  it('does not flag the same words outside the section', () => {
    expect(checkIosSectionInvariants(`<p>Pro $9 coming soon</p>${GOOD}`)).toEqual([]);
  });

  it('flags a form that does not post through the notify form hooks', () => {
    expect(checkIosSectionInvariants(section('<p>x</p>', '<form></form>')).join(' ')).toMatch(/data-notify-form/);
  });

  it('flags a form that adds a field the /api/waitlist endpoint would reject', () => {
    const extra = FORM.replace('<button', '<input name="platform" value="ios"><button');
    expect(checkIosSectionInvariants(section('<p>x</p>', extra)).join(' ')).toMatch(/platform/);
  });

  it('flags a form without the privacy policy link in its consent copy', () => {
    const noConsent = FORM.replace('<a href="/privacy">privacy policy</a>', 'privacy policy');
    expect(checkIosSectionInvariants(section('<p>x</p>', noConsent)).join(' ')).toMatch(/privacy/);
  });

  it('flags a form that posts off-site, which form-action \'self\' would block', () => {
    const offsite = FORM.replace('<form class="notify-form"', '<form action="https://example.com/x" class="notify-form"');
    expect(checkIosSectionInvariants(section('<p>x</p>', offsite)).join(' ')).toMatch(/form-action/);
  });
});
