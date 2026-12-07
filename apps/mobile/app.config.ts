// Dynamic Expo config (T-1214). Expo reads app.json first and hands its `expo` object to this function as `config`; the function returns it
// unchanged except for one thing: a build whose EXPO_PUBLIC_APP_ENV is `staging` (the `review` profile, eas.json) also claims
// `webcredentials:staging.zuzime.com`, so iOS lets it create passkeys for the staging relying party. Every other build (prod, preview,
// development, none) gets app.json's two zuzime.com entries and never claims the staging rpId. EAS evaluates a profile's `env` before it
// evaluates this file, so the value is the build's own.

/** The part of the Expo config this file touches; everything else passes through as given. */
interface ExpoConfigLike {
  ios?: { associatedDomains?: string[] } & Record<string, unknown>;
  [key: string]: unknown;
}

/** The staging relying party's associated domain: the same host as `AUTH_RP_IDS.staging` in apps/api/src/config.ts (a test compares them). */
export const STAGING_WEBCREDENTIALS = 'webcredentials:staging.zuzime.com';

/** `config` with the staging passkey domain added when `appEnv` is exactly `staging`; a new object, the input is not changed. */
export function withAppEnv(config: ExpoConfigLike, appEnv: string | undefined): ExpoConfigLike {
  if (appEnv !== 'staging') return config;
  const domains = config.ios?.associatedDomains ?? [];
  if (domains.includes(STAGING_WEBCREDENTIALS)) return config;
  return { ...config, ios: { ...config.ios, associatedDomains: [...domains, STAGING_WEBCREDENTIALS] } };
}

export default ({ config }: { config: ExpoConfigLike }): ExpoConfigLike => withAppEnv(config, process.env['EXPO_PUBLIC_APP_ENV']);
