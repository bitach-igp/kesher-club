// "Your Israel profile" in Settings (T-1102): a returning member sees what they saved and edits it. Same model and view
// as the sign-up step; here saving stays on the screen and says so. Below it, the "Funding links" row (T-1374) while
// `wallet.funderLink` is on.
import { useMemo } from 'react';
import { useApi } from '../../src/api.ts';
import { useRouter } from '../../src/navigation.ts';
import { createProfileModel } from '../(auth)/profile.model.ts';
import { ProfileView } from '../(auth)/profile.tsx';
import { SettingsFundingLinksRow } from './funding-links.tsx';

export default function ProfileSettingsScreen() {
  const api = useApi();
  const router = useRouter();
  const model = useMemo(() => createProfileModel({ profile: api.recipientProfile, router, context: 'settings' }), [api, router]);
  return (
    <>
      <ProfileView model={model} context="settings" />
      <SettingsFundingLinksRow />
    </>
  );
}
