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

  // T-1273 (owner answer (a), phase-1-decisions E1): "membership" stays the product word; the two funder "not
  // available yet" promises say what is true today instead. Scoped to the funder, family and billing keys: the other
  // "not available yet" values (pay.link.unavailable, join.off, referral.unavailable) are outside this card.
  const NOT_YET: readonly RegExp[] = [/not available yet/i, /עדיין אינה זמינה/, /עדיין אינו זמין/, /עדיין לא זמין/];
  for (const lang of ['en', 'he'] as const) {
    it(`${lang}: no funder, family or billing value promises "not available yet"`, () => {
      const offenders = Object.entries(COPY[lang])
        .filter(([key]) => /^(funder|family|billing)\./.test(key))
        .flatMap(([key, text]) => NOT_YET.filter((re) => re.test(text)).map((re) => `${key} (${re.source})`));
      expect(offenders).toEqual([]);
    });
  }

  it('funder.off and family.off state that billing is waived and nothing is charged', () => {
    expect(COPY.en['funder.off']).toBe('Membership billing is waived, so nothing is charged.');
    expect(COPY.en['family.off']).toBe('The family view is not shown while membership billing is waived. Nothing is charged.');
    expect(COPY.he['funder.off']).toBe('דמי החברות מבוטלים, ולכן לא מחויב דבר.');
    expect(COPY.he['family.off']).toBe('תצוגת המשפחה אינה מוצגת כל עוד דמי החברות מבוטלים. לא מחויב דבר.');
  });

  it('the English and Hebrew key sets still match', () => {
    expect(Object.keys(COPY.he).sort()).toEqual(Object.keys(COPY.en).sort());
  });
});
