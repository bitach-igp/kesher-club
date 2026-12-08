// The member app's build-time configuration (T-0033). Expo inlines each `process.env.EXPO_PUBLIC_*` it
// finds spelled out in full, so `buildEnv()` names both keys literally and nothing else reads them.
// A bad value fails the bundle's start with a ConfigError that names the key, never the value.
//
// Per environment (T-0058, owner decision 2026-12-03): a `prod` build takes the production API and nothing else, and no other
// environment may take it, so a store build cannot reach staging and a development or review build cannot reach production. A
// `staging` or `preview` build takes a host under the launch domain. `eas.json` sets one pair of keys per profile; a missing or wrong
// value is refused here, at the bundle's start, rather than shipped.
import { APP_ENVS, ConfigError } from '@zuz/domain';
import type { SupportContacts } from './support.ts';

export type AppEnv = (typeof APP_ENVS)[number];

export interface MobileConfig {
  /** The API's base URL, `/v1` included or not. */
  apiUrl: string;
  appEnv: AppEnv;
  /** The support contacts (T-1267). Absent only in a development build that set none. */
  support?: SupportContacts;
}

export interface MobileEnv {
  EXPO_PUBLIC_API_URL?: string | undefined;
  EXPO_PUBLIC_APP_ENV?: string | undefined;
  /** Required of every build but development. */
  EXPO_PUBLIC_SUPPORT_EMAIL?: string | undefined;
  EXPO_PUBLIC_SUPPORT_PHONE?: string | undefined;
  EXPO_PUBLIC_SUPPORT_WHATSAPP?: string | undefined;
  EXPO_PUBLIC_EMERGENCY_PHONE?: string | undefined;
  EXPO_PUBLIC_FAQ_URL?: string | undefined;
}

/** The launch domain (owner decision D1, 2026-12-03) and the API hosts under it. */
export const LAUNCH_DOMAIN = 'zuzime.com';
export const PROD_API_HOST = `api.${LAUNCH_DOMAIN}`;
export const PROD_API_URL = `https://${PROD_API_HOST}`;
export const STAGING_DOMAIN = `staging.${LAUNCH_DOMAIN}`;
/**
 * The staging API the development, preview and review profiles use: the market API of the staging environment, which is the host
 * infra creates (`api-<market>.<domain>`, `docs/setup/deploy.md`). DEPENDENT on staging's domain being `staging.zuzime.com` and on
 * the market chosen: confirm when staging is deployed (T-0060). `https://api.zuzime.com` itself does not exist yet (see the runbook).
 */
export const STAGING_API_URL = `https://api-il.${STAGING_DOMAIN}`;
const V1_PATHS = new Set(['/', '/v1', '/v1/']);

/** Plain http only to this machine: a development build against the local stack (T-0031). */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

const E164 = /^\+[1-9]\d{6,14}$/;
const EMAIL = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

/** The FAQ page: https, on the launch domain or a host under it, no user or port. */
function faqOk(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && u.username === '' && u.password === '' && u.port === '' && (u.hostname === LAUNCH_DOMAIN || u.hostname.endsWith(`.${LAUNCH_DOMAIN}`));
  } catch {
    return false;
  }
}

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
    else if (url) {
      // Every environment: a bare origin, optionally with /v1. No userinfo (`https://api.zuzime.com@evil.example`), no port, no query,
      // no fragment, no other path, no trailing-dot host, and no port except on this machine (the local stack listens on 3000).
      const host0 = url.hostname;
      const shape = url.username === '' && url.password === '' && (url.port === '' || LOOPBACK.has(host0)) && url.search === '' && url.hash === '' && V1_PATHS.has(url.pathname) && !url.hostname.endsWith('.');
      const host = url.hostname;
      const before = invalid.length;
      const underLaunch = host === LAUNCH_DOMAIN || host.endsWith(`.${LAUNCH_DOMAIN}`);
      const underStaging = host.endsWith(`.${STAGING_DOMAIN}`);
      if (!shape) invalid.push('EXPO_PUBLIC_API_URL: must be a plain origin, optionally with /v1: no user, port (except on this machine), query, fragment or other path');
      else if (rawEnv === 'prod') {
        if (url.protocol !== 'https:' || host !== PROD_API_HOST) invalid.push(`EXPO_PUBLIC_API_URL: a prod build takes the production API (${PROD_API_URL}) only`);
      } else if (host === PROD_API_HOST) invalid.push('EXPO_PUBLIC_API_URL: only a prod build may use the production API');
      else if (underLaunch && !underStaging) invalid.push(`EXPO_PUBLIC_API_URL: outside a prod build, a ${LAUNCH_DOMAIN} host must be under ${STAGING_DOMAIN}`);
      else if ((rawEnv === 'staging' || rawEnv === 'preview') && !underStaging) invalid.push(`EXPO_PUBLIC_API_URL: a ${rawEnv} build takes an https host under ${STAGING_DOMAIN}`);
      if (invalid.length === before) apiUrl = url.href.replace(/\/$/, '');
    }
  }
  const appEnv = APP_ENVS.find((e) => e === rawEnv);
  if (rawEnv && !appEnv) invalid.push(`EXPO_PUBLIC_APP_ENV: must be one of ${APP_ENVS.join(', ')}`);

  // The support contacts (T-1267). An empty value is an absent one. Only the e-mail is required, and not of a development build.
  const text = (v: string | undefined) => (v === undefined || v === '' ? undefined : v);
  const email = text(env.EXPO_PUBLIC_SUPPORT_EMAIL);
  if (!email && rawEnv !== 'development') missing.push('EXPO_PUBLIC_SUPPORT_EMAIL');
  else if (email && !EMAIL.test(email)) invalid.push('EXPO_PUBLIC_SUPPORT_EMAIL: not an e-mail address');
  const phones: [keyof MobileEnv, 'helpLine' | 'whatsapp' | 'emergency'][] = [
    ['EXPO_PUBLIC_SUPPORT_PHONE', 'helpLine'],
    ['EXPO_PUBLIC_SUPPORT_WHATSAPP', 'whatsapp'],
    ['EXPO_PUBLIC_EMERGENCY_PHONE', 'emergency'],
  ];
  const contacts: Partial<Record<'helpLine' | 'whatsapp' | 'emergency', string>> = {};
  for (const [key, field] of phones) {
    const v = text(env[key]);
    if (v === undefined) continue;
    if (E164.test(v)) contacts[field] = v;
    else invalid.push(`${key}: must be a phone number in E.164 form`);
  }
  const faq = text(env.EXPO_PUBLIC_FAQ_URL);
  if (faq !== undefined && !faqOk(faq)) invalid.push(`EXPO_PUBLIC_FAQ_URL: must be an https address on ${LAUNCH_DOMAIN}`);

  if (missing.length || invalid.length || !appEnv) throw new ConfigError(missing, invalid);
  const support: SupportContacts = { email: email ?? '', ...(contacts.helpLine ? { helpLine: contacts.helpLine } : {}), ...(contacts.whatsapp ? { whatsapp: contacts.whatsapp } : {}), ...(contacts.emergency ? { emergency: contacts.emergency } : {}), ...(faq ? { faqUrl: faq } : {}) };
  const anySupport = email !== undefined || Object.keys(support).length > 1;
  return { apiUrl, appEnv, ...(anySupport ? { support } : {}) };
}

/** The keys as the bundler inlined them: each is spelled out in full, so Expo replaces it. */
export const buildEnv = (): MobileEnv => ({
  EXPO_PUBLIC_API_URL: process.env.EXPO_PUBLIC_API_URL,
  EXPO_PUBLIC_APP_ENV: process.env.EXPO_PUBLIC_APP_ENV,
  EXPO_PUBLIC_SUPPORT_EMAIL: process.env.EXPO_PUBLIC_SUPPORT_EMAIL,
  EXPO_PUBLIC_SUPPORT_PHONE: process.env.EXPO_PUBLIC_SUPPORT_PHONE,
  EXPO_PUBLIC_SUPPORT_WHATSAPP: process.env.EXPO_PUBLIC_SUPPORT_WHATSAPP,
  EXPO_PUBLIC_EMERGENCY_PHONE: process.env.EXPO_PUBLIC_EMERGENCY_PHONE,
  EXPO_PUBLIC_FAQ_URL: process.env.EXPO_PUBLIC_FAQ_URL,
});
