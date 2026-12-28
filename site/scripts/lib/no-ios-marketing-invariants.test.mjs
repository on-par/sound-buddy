import { describe, expect, it } from 'vitest';
import { checkNoIosMarketing } from './no-ios-marketing-invariants.mjs';

describe('checkNoIosMarketing', () => {
  it('passes a page that does not promote the iPhone and iPad app', () => {
    expect(checkNoIosMarketing('<section id="pricing"><h2>Pricing</h2><a href="/support">Support</a></section>')).toEqual([]);
  });

  it('flags an #ios section', () => {
    expect(checkNoIosMarketing('<section id="ios" class="section"></section>').join(' ')).toMatch(/id="ios"/);
  });

  it('flags a link to the #ios anchor', () => {
    expect(checkNoIosMarketing('<a href="/#ios">iPhone</a>').join(' ')).toMatch(/#ios/);
    expect(checkNoIosMarketing('<a href="#ios">iPhone</a>').join(' ')).toMatch(/#ios/);
  });

  it('flags the Get notified form', () => {
    expect(checkNoIosMarketing('<form data-notify-form></form>').join(' ')).toMatch(/notify form/);
  });

  it('flags a TestFlight mention in visible text, but not in markup', () => {
    expect(checkNoIosMarketing('<p>In beta through Apple\'s TestFlight.</p>').join(' ')).toMatch(/TestFlight/);
    expect(checkNoIosMarketing('<p class="testflight">Beta</p>')).toEqual([]);
  });

  it('reports every problem at once', () => {
    expect(checkNoIosMarketing('<section id="ios"><form data-notify-form></form>TestFlight</section>')).toHaveLength(3);
  });
});
