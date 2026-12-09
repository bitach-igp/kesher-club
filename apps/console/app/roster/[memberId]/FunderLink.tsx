'use client';
// I06's "Parent's sign-up link" card (T-1376): one button, one line for the answer. The decisions live in src/funder-link.ts.
import { useState } from 'react';
import { lineOf, pressFor, settled, type FunderLinkAnswer, type Press } from '../../../src/funder-link.ts';
import { t, type Locale } from '../../../src/i18n.ts';
import { sendFunderLink } from './actions.ts';

export function FunderLink({ locale, memberId }: { locale: Locale; memberId: string }) {
  const [press, setPress] = useState<Press | undefined>();
  const [answer, setAnswer] = useState<FunderLinkAnswer | undefined>();
  const [busy, setBusy] = useState(false);
  if (answer?.kind === 'hidden') return null;
  const line = answer ? lineOf(answer, locale) : undefined;
  const send = async () => {
    const p = pressFor(press, memberId, () => crypto.randomUUID());
    setPress(p);
    setBusy(true);
    const r = await sendFunderLink(memberId, p.key);
    setBusy(false);
    const a: FunderLinkAnswer = r.ok ? r.value : { kind: 'error' };
    setAnswer(a);
    if (settled(a)) setPress(undefined);
  };
  return (
    <div className="card" data-testid="student-funder-link">
      <h2>{t('funderLink.title', locale)}</h2>
      <button type="button" onClick={send} disabled={busy} data-testid="funder-link-send">
        {busy ? t('funderLink.sending', locale) : t('funderLink.send', locale)}
      </button>
      {line ? (
        <p role={line.error ? 'alert' : 'status'} className={line.error ? 'error' : undefined} data-testid="funder-link-line">{line.text}</p>
      ) : null}
    </div>
  );
}
