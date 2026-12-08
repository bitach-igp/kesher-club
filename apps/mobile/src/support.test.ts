// T-1267: the Help hub lists only the support contacts that exist, and the emergency entry exists only with a number.
import { describe, expect, it } from 'vitest';
import { emergencyAvailable, helpRows, NO_SUPPORT, type SupportContacts } from './support.ts';

const all: SupportContacts = { email: 'support@zuzime.com', helpLine: '+97231234567', whatsapp: '+972501234567', emergency: '+97239999999', faqUrl: 'https://zuzime.com/help' };

describe('helpRows (T-1267)', () => {
  it('lists call, WhatsApp, e-mail and FAQ, in that order, when every contact exists', () => {
    expect(helpRows(all)).toEqual([
      { key: 'call', url: 'tel:+97231234567' },
      { key: 'whatsapp', url: 'https://wa.me/972501234567' },
      { key: 'email', url: 'mailto:support@zuzime.com' },
      { key: 'faq', url: 'https://zuzime.com/help' },
    ]);
  });

  it('lists only the values present, and there is never a chat row', () => {
    expect(helpRows({ email: 'support@zuzime.com' }).map((r) => r.key)).toEqual(['email']);
    expect(helpRows({ email: 'support@zuzime.com', faqUrl: 'https://zuzime.com/help' }).map((r) => r.key)).toEqual(['email', 'faq']);
    expect(helpRows({ email: 'support@zuzime.com', whatsapp: '+972501234567' }).map((r) => r.key)).toEqual(['whatsapp', 'email']);
    for (const c of [all, NO_SUPPORT]) expect(helpRows(c).map((r) => r.key as string)).not.toContain('chat');
  });

  it('a build with no contacts at all lists nothing', () => {
    expect(helpRows(NO_SUPPORT)).toEqual([]);
  });
});

describe('emergencyAvailable (T-1267)', () => {
  it('is true only with an emergency number', () => {
    expect(emergencyAvailable(all)).toBe(true);
    expect(emergencyAvailable({ email: 'support@zuzime.com', helpLine: '+97231234567' })).toBe(false);
    expect(emergencyAvailable({ email: 'support@zuzime.com', emergency: '' })).toBe(false);
    expect(emergencyAvailable(NO_SUPPORT)).toBe(false);
  });
});
