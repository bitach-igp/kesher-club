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

  // T-1273 (owner answer (a), phase-1-decisions E1): no value promises "not available yet". These three keys still do
  // and are each a later card's job, not this one's; every other key, in both locales, must be clean.
  const NOT_YET: readonly RegExp[] = [/not available yet/i, /עדיין אינה זמינה/, /עדיין אינו זמין/, /עדיין לא זמין/];
  const KNOWN_LATER: readonly string[] = [
    'pay.link.unavailable', // later card: request links copy
    'join.off', // later card: join-by-invite copy
    'referral.unavailable', // later card: referral copy
  ];
  for (const lang of ['en', 'he'] as const) {
    it(`${lang}: no value promises "not available yet", except the three known keys`, () => {
      const offenders = Object.entries(COPY[lang])
        .filter(([key]) => !KNOWN_LATER.includes(key))
        .flatMap(([key, text]) => NOT_YET.filter((re) => re.test(text)).map((re) => `${key} (${re.source})`));
      expect(offenders).toEqual([]);
    });
  }

  it('funder.off says billing is waived and nothing is charged; family.off is a plain, true line', () => {
    expect(COPY.en['funder.off']).toBe('Membership billing is waived, so nothing is charged.');
    expect(COPY.en['family.off']).toBe('The family view is not available.');
    expect(COPY.he['funder.off']).toBe('דמי החברות מבוטלים, ולכן לא מחויב דבר.');
    expect(COPY.he['family.off']).toBe('תצוגת המשפחה אינה זמינה.');
  });

  it('the English and Hebrew key sets still match', () => {
    expect(Object.keys(COPY.he).sort()).toEqual(Object.keys(COPY.en).sort());
  });
});
