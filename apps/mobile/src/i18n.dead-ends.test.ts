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

  // T-1273 (owner answer (a), phase-1-decisions E1), emptied by T-1394: no value, in either locale, promises "not available yet".
  const NOT_YET: readonly RegExp[] = [/not available yet/i, /עדיין אינה זמינה/, /עדיין אינו זמין/, /עדיין לא זמין/];
  for (const lang of ['en', 'he'] as const) {
    it(`${lang}: no value promises "not available yet"`, () => {
      const offenders = Object.entries(COPY[lang]).flatMap(([key, text]) => NOT_YET.filter((re) => re.test(text)).map((re) => `${key} (${re.source})`));
      expect(offenders).toEqual([]);
    });
  }

  it('the last three off lines say what is true and promise nothing (Hebrew unreviewed)', () => {
    expect(COPY.en['pay.link.unavailable']).toBe('Request links are not available.');
    expect(COPY.he['pay.link.unavailable']).toBe('קישורי בקשה אינם זמינים.');
    expect(COPY.en['join.off']).toBe('Membership billing is waived, so this invite cannot be accepted.');
    expect(COPY.he['join.off']).toBe('דמי החברות מבוטלים, ולכן לא ניתן לאשר את ההזמנה.');
    expect(COPY.en['referral.unavailable']).toBe('Referral codes are not available.');
    expect(COPY.he['referral.unavailable']).toBe('קודי הפניה אינם זמינים.');
    for (const key of ['pay.link.unavailable', 'join.off', 'referral.unavailable'] as const) {
      for (const lang of ['en', 'he'] as const) expect(COPY[lang][key], `${lang} ${key}`).not.toMatch(/yet|soon|עדיין|בקרוב/i);
    }
  });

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
