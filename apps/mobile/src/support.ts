// Public support contacts (e-mail, help line, WhatsApp, FAQ, emergency). Content, not secrets; provided by the app shell from the
// build config (T-1267) so no screen hard-codes one. Only the e-mail is required of a store build; every other contact is shown only
// when it exists.
import { createContext, useContext } from 'react';

export interface SupportContacts {
  /** The support address. Empty only in a development build that configured none. */
  email: string;
  /** E.164 */
  helpLine?: string;
  /** E.164, used for https://wa.me/<digits> */
  whatsapp?: string;
  /** E.164. Without one the Emergency entry does not exist. */
  emergency?: string;
  faqUrl?: string;
}

/** No contact configured (a development build): the provider is still mounted, so Help renders and lists nothing. */
export const NO_SUPPORT: SupportContacts = { email: '' };

export const SupportContext = createContext<SupportContacts | undefined>(undefined);
export const SupportProvider = SupportContext.Provider;
export function useSupport(): SupportContacts {
  const s = useContext(SupportContext);
  if (!s) throw new Error('SupportProvider is missing');
  return s;
}

export const telUrl = (e164: string): string => `tel:${e164}`;
export const mailtoUrl = (address: string): string => `mailto:${address}`;
export const whatsappUrl = (e164: string): string => `https://wa.me/${e164.replace(/\D/g, '')}`;

export interface HelpRow {
  key: 'call' | 'whatsapp' | 'email' | 'faq';
  url: string;
}

/** The Help hub's rows, in order, for the contacts that exist only. There is no in-app chat. */
export function helpRows(c: SupportContacts): HelpRow[] {
  const rows: HelpRow[] = [];
  if (c.helpLine) rows.push({ key: 'call', url: telUrl(c.helpLine) });
  if (c.whatsapp) rows.push({ key: 'whatsapp', url: whatsappUrl(c.whatsapp) });
  if (c.email) rows.push({ key: 'email', url: mailtoUrl(c.email) });
  if (c.faqUrl) rows.push({ key: 'faq', url: c.faqUrl });
  return rows;
}

/** The Emergency entry exists only with an emergency number. */
export const emergencyAvailable = (c: SupportContacts): boolean => Boolean(c.emergency);
