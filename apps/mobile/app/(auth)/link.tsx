// The `link?token=` screen (T-1373): who the link is from, in one sentence that also says accepting shows no money, and Accept.
// Read signed in; a signed-out person signs in or up first and comes back here. No amount, account or card is ever shown.
import { uuidv7 } from '@zuz/domain';
import { useEffect, useMemo } from 'react';
import { useApi } from '../../src/api.ts';
import { Banner, Button, EmptyState, Screen, Skeleton, Txt } from '../../src/components/index.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useParams, useRouter } from '../../src/navigation.ts';
import { useSession } from '../../src/session.ts';
import { createLinkModel, type LinkModel } from './link.model.ts';

export default function LinkScreen() {
  const api = useApi();
  const router = useRouter();
  const params = useParams();
  const session = useSession();
  const model = useMemo(() => createLinkModel({ api: api.fundingLinks, router, token: params['token'], signedIn: () => session.accessToken() !== undefined, newKey: uuidv7 }), [api, router, params, session]);
  return <LinkView model={model} />;
}

export function LinkView({ model }: { model: LinkModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const router = useRouter();
  useEffect(() => void model.load(), [model]);
  const title = t('link.title', locale);

  if (s.mode === 'loading') {
    return (
      <Screen title={title} testID="screen-link">
        <Skeleton />
      </Screen>
    );
  }
  if (s.mode === 'signin') {
    return (
      <Screen title={title} testID="screen-link-signin">
        <EmptyState title={title} body={t('invite.signIn', locale)} action={<Button label={t('invite.signIn', locale)} onPress={model.signIn} testID="link-signin" />} />
      </Screen>
    );
  }
  if (s.mode === 'verify') {
    return (
      <Screen title={title} testID="screen-link-verify">
        <Txt>{t('link.verify', locale)}</Txt>
        <Button label={t('link.verify.action', locale)} onPress={model.verify} testID="link-verify" />
        <Button label={t('common.retry', locale)} variant="secondary" onPress={() => void model.load()} testID="link-recheck" />
      </Screen>
    );
  }
  if (s.mode === 'error') {
    return (
      <Screen title={title} testID="screen-link-error">
        <Banner tone="danger" body={t(s.error ?? 'link.error', locale)} action={{ label: t('common.retry', locale), onPress: () => void model.load() }} />
      </Screen>
    );
  }
  if (s.mode === 'expired' || s.mode === 'used' || s.mode === 'off' || s.mode === 'done') {
    return (
      <Screen title={title} testID={`screen-link-${s.mode}`}>
        <EmptyState title={title} body={t(`link.${s.mode}`, locale)} action={<Button label={t('common.continue', locale)} variant="secondary" onPress={() => router.replace('/')} />} />
      </Screen>
    );
  }
  if (s.mode === 'own') {
    return (
      <Screen title={title} testID="screen-link-own">
        <EmptyState title={title} body={t(s.kind === 'from_funder' ? 'link.own.funder' : 'link.own.institution', locale)} action={<Button label={t('common.continue', locale)} variant="secondary" onPress={() => router.replace('/')} />} />
      </Screen>
    );
  }
  // The names are other people's text (the funder's display name, the member's name), shown as written.
  const sentence =
    s.kind === 'from_institution'
      ? t('link.fromInstitution', locale, { member: s.memberName ?? '', institution: s.institutionName ?? '' })
      : t('link.fromFunder', locale, { funder: s.funderName?.trim() ? s.funderName : t('link.someone', locale) });
  return (
    <Screen title={title} testID="screen-link-open" footer={<Button label={t('link.accept', locale)} onPress={() => void model.accept()} loading={s.busy} testID="link-accept" />}>
      {s.error ? <Banner tone="danger" body={t(s.error, locale)} testID="link-error" /> : null}
      <Txt testID="link-sentence">{sentence}</Txt>
    </Screen>
  );
}
