// The member app's build-time configuration (T-0033). Expo inlines each `process.env.EXPO_PUBLIC_*` it
// finds spelled out in full, so `buildEnv()` names both keys literally and nothing else reads them.
// A bad value fails the bundle's start with a ConfigError that names the key, never the value.
//
// Per environment (T-0058, owner decision 2026-12-03): a `prod` build takes the production API and nothing else, and no other
// environment may take it, so a store build cannot reach staging and a development or review build cannot reach production. A
// `staging` or `preview` build takes a host under the launch domain. `eas.json` sets one pair of keys per profile; a missing or wrong
// value is refused here, at the bundle's start, rather than shipped.
import { APP_ENVS, ConfigError } from '@kesher/domain';

export type AppEnv = (typeof APP_ENVS)[number];

export interface MobileConfig {
  /** The API's base URL, `/v1` included or not. */
  apiUrl: string;
  appEnv: AppEnv;
}

export interface MobileEnv {
  EXPO_PUBLIC_API_URL?: string | undefined;
  EXPO_PUBLIC_APP_ENV?: string | undefined;
}

/** The launch domain (owner decision D1, 2026-12-03) and the API hosts under it. */
export const LAUNCH_DOMAIN = 'zuzime.com';
export const PROD_API_HOST = `api.${LAUNCH_DOMAIN}`;
export const PROD_API_URL = `https://${PROD_API_HOST}`;
/** The staging API the development, preview and review profiles use. Staging is not deployed yet (T-0060): confirm the host there. */
export const STAGING_API_URL = `https://api.staging.${LAUNCH_DOMAIN}`;

/** Plain http only to this machine: a development build against the local stack (T-0031). */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export function parseMobileConfig(env: MobileEnv): MobileConfig {
  const missing: string[] = [];
  const invalid: string[] = [];
  const rawUrl = env.EXPO_PUBLIC_API_URL;
  const rawEnv = env.EXPO_PUBLIC_APP_ENV;
  if (!rawUrl) missing.push('EXPO_PUBLIC_API_URL');
  if (!rawEnv) missing.push('EXPO_PUBLIC_APP_ENV');

  let apiUrl = '';
  if (rawUrl) {
    let url: URL | undefined;
    try {
      url = new URL(rawUrl);
    } catch {
      invalid.push('EXPO_PUBLIC_API_URL: not a URL');
    }
    if (url && url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) invalid.push('EXPO_PUBLIC_API_URL: must be https, or http on localhost');
    else if (url) apiUrl = url.href.replace(/\/$/, '');
    if (url && apiUrl) {
      const isProdApi = url.protocol === 'https:' && url.hostname === PROD_API_HOST;
      if (rawEnv === 'prod') {
        if (!isProdApi || url.port !== '' || url.username !== '' || url.password !== '') invalid.push(`EXPO_PUBLIC_API_URL: a prod build takes the production API (${PROD_API_URL}) only`);
      } else if (isProdApi) invalid.push('EXPO_PUBLIC_API_URL: only a prod build may use the production API');
      else if ((rawEnv === 'staging' || rawEnv === 'preview') && !(url.protocol === 'https:' && url.hostname.endsWith(`.${LAUNCH_DOMAIN}`))) invalid.push(`EXPO_PUBLIC_API_URL: a ${rawEnv} build takes an https host under ${LAUNCH_DOMAIN}`);
    }
  }
  const appEnv = APP_ENVS.find((e) => e === rawEnv);
  if (rawEnv && !appEnv) invalid.push(`EXPO_PUBLIC_APP_ENV: must be one of ${APP_ENVS.join(', ')}`);

  if (missing.length || invalid.length || !appEnv) throw new ConfigError(missing, invalid);
  return { apiUrl, appEnv };
}

/** The two keys as the bundler inlined them. */
export const buildEnv = (): MobileEnv => ({ EXPO_PUBLIC_API_URL: process.env.EXPO_PUBLIC_API_URL, EXPO_PUBLIC_APP_ENV: process.env.EXPO_PUBLIC_APP_ENV });
