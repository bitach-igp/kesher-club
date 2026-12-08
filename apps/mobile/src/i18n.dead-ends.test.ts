// T-1268: no member-visible string promises a feature that is not there, names a placeholder, or says
// "soon". Hebrew/English key parity is checked in i18n.test.ts (T-0013) and not repeated here.
import { describe, expect, it } from 'vitest';
import { COPY } from './i18n.ts';

const BANNED: readonly RegExp[] = [/coming soon/i, /soon/i, /בקרוב/, /TODO/, /TBD/, /lorem/i, /placeholder/i, /example\./i, /Kesher/i];

describe('copy has no dead ends (T-1268)', () => {
  for (const lang of ['en', 'he'] as const) {
    it(`${lang}: no value contains a promise or placeholder word`, () => {
      const offenders = Object.entries(COPY[lang]).flatMap(([key, text]) => BANNED.filter((re) => re.test(text)).map((re) => `${key} (${re.source})`));
      expect(offenders).toEqual([]);
    });
  }

  it('the Coming soon badge key is gone from both locales', () => {
    expect('hub.addon.off' in COPY.en).toBe(false);
    expect('hub.addon.off' in COPY.he).toBe(false);
  });
});
