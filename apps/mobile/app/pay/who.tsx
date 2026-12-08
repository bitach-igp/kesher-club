// T-1185 who: steps 1 to 3 of the send wizard on one scrolling screen, the recipient's name, what they are and their connection to Israel.
// All of it is the sender's own words, shown back as plain text and never interpreted; the example hints are hint text, never filled in.
// The model still exposes the three as ordered steps (`WHO_STEPS`), so a later design can split the screen.
import { useEffect } from 'react';
import { Banner, Button, Card, ListRow, Screen, TextField, Txt } from '../../src/components/index.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { usePayModel } from './index.tsx';
import { CONTEXT_CATEGORIES, CONTEXT_CONNECTION_MAX, WHO_NAME_MAX, whoStepsOf, type PayModel } from './pay.model.ts';

export default function WhoScreen() {
  return <WhoView model={usePayModel()} />;
}

export function WhoView({ model }: { model: PayModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => {
    void model.loadContext();
    void model.resolveRecipient();
  }, [model]);
  const ready = whoStepsOf(s).every((x) => x.valid);
  return (
    <Screen
      title={t('pay.who.title', locale)}
      subtitle={t('pay.who.intro', locale)}
      testID="screen-pay-who"
      footer={
        <>
          {ready ? null : (
            <Txt variant="caption" tone="secondary" testID="who-incomplete">
              {t('pay.who.incomplete', locale)}
            </Txt>
          )}
          <Button label={t('pay.who.next', locale)} onPress={model.goWhoNext} disabled={!ready} testID="who-next" />
        </>
      }
    >
      {s.error ? <Banner tone="danger" body={t(s.error.key, locale, s.error.vars)} testID="who-error" /> : null}
      <Card testID="who-name-step">
        <Txt variant="caption" tone="secondary">
          {t('pay.who.step', locale, { n: 1, total: 3 })}
        </Txt>
        <TextField label={t('pay.who.name.label', locale)} helper={t('pay.who.name.helper', locale, { max: WHO_NAME_MAX })} value={s.who.name} onChangeText={model.setWhoName} maxLength={WHO_NAME_MAX} testID="who-name" />
        {s.recipientName ? (
          <Txt variant="caption" tone="secondary" testID="who-member-name">
            {t('pay.who.name.member', locale, { name: s.recipientName })}
          </Txt>
        ) : null}
      </Card>
      <Card testID="who-category-step">
        <Txt variant="caption" tone="secondary">
          {t('pay.who.step', locale, { n: 2, total: 3 })}
        </Txt>
        <Txt variant="headline">{t('pay.who.category.label', locale)}</Txt>
        {CONTEXT_CATEGORIES.map((c, i) => (
          <ListRow key={c} title={t(`profile.category.${c}`, locale)} {...(s.context.category === c ? { trailing: '✓' } : {})} onPress={() => model.setContextCategory(c)} accessibilityState={{ selected: s.context.category === c }} accessibilityLabel={t(`profile.category.${c}`, locale)} testID={`who-category-${c}`} last={i === CONTEXT_CATEGORIES.length - 1} />
        ))}
      </Card>
      <Card testID="who-connection-step">
        <Txt variant="caption" tone="secondary">
          {t('pay.who.step', locale, { n: 3, total: 3 })}
        </Txt>
        <TextField label={t('pay.who.connection.label', locale)} helper={t('pay.who.connection.helper', locale)} value={s.context.israelConnection} onChangeText={model.setContextConnection} maxLength={CONTEXT_CONNECTION_MAX} testID="who-connection" />
        <Txt variant="caption" tone="secondary" testID="who-connection-examples">
          {t('pay.who.connection.examples', locale)}
        </Txt>
        <Txt variant="caption" tone="secondary" testID="who-connection-count">
          {t('pay.who.connection.count', locale, { count: model.contextCount(), max: CONTEXT_CONNECTION_MAX })}
        </Txt>
      </Card>
    </Screen>
  );
}
