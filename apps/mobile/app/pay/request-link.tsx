// M16b share a request link (T-1109): ask someone who has not joined yet. The model makes the link and hands it to the platform
// share sheet; the same screen lists the links made so far and can cancel an open one. The API calls are bound in a follow-up
// (`api.ts` is not on this card), so until then the screen says the feature is not available.
import { useEffect, useMemo } from 'react';
import { Share } from 'react-native';
import { useApi, type Api } from '../../src/api.ts';
import { Banner, Button, Screen, TextField, Txt } from '../../src/components/index.ts';
import { legalBuild } from '../../src/consent.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useRouter } from '../../src/navigation.ts';
import { createRequestLinkModel, type RequestLinkApi, type RequestLinkModel } from './request-link.model.ts';

export default function RequestLinkScreen() {
  const api = useApi() as Api & { requestLinks?: RequestLinkApi };
  const router = useRouter();
  const locale = useLocale();
  const base = legalBuild().webBaseUrl;
  const model = useMemo(
    () => (api.requestLinks && base ? createRequestLinkModel({ links: api.requestLinks, share: (message) => Share.share({ message }), router, linkBase: base, locale }) : undefined),
    [api, router, base, locale],
  );
  if (!model) {
    return (
      <Screen title={t('pay.link.title', locale)} testID="screen-pay-request-link">
        <Banner tone="danger" body={t('pay.link.unavailable', locale)} testID="request-link-unavailable" />
      </Screen>
    );
  }
  return <RequestLinkView model={model} />;
}

export function RequestLinkView({ model }: { model: RequestLinkModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => void model.load(), [model]);
  return (
    <Screen title={t('pay.link.title', locale)} testID="screen-pay-request-link" footer={<Button label={t('pay.link.create', locale)} onPress={() => void model.create()} loading={s.busy} disabled={!s.amountText.trim()} testID="request-link-create" />}>
      {s.error ? <Banner tone="danger" body={t(s.error.key, locale, s.error.vars)} testID="request-link-error" /> : null}
      {s.notice ? <Banner tone="success" body={t(s.notice.key, locale, s.notice.vars)} testID="request-link-notice" /> : null}
      <Txt>{t('pay.link.intro', locale)}</Txt>
      <TextField label={t('pay.amount.label', locale)} value={s.amountText} onChangeText={model.setAmount} keyboardType="decimal-pad" testID="request-link-amount" />
      <TextField label={t('pay.amount.note', locale)} helper={t('pay.amount.noteHelper', locale)} value={s.note} onChangeText={model.setNote} maxLength={140} testID="request-link-note" />
      {s.link ? <Button label={t('pay.link.shareAgain', locale)} variant="secondary" onPress={() => void model.shareAgain()} testID="request-link-again" /> : null}
      {s.link ? <Button label={t('pay.link.cancel', locale)} variant="secondary" onPress={() => void model.cancel(s.link!.id)} disabled={s.busy} testID="request-link-cancel" /> : null}
    </Screen>
  );
}
