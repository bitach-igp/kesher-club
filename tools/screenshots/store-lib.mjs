// T-1263: the pure parts of the store-size screenshot mode. Shared by store.mjs and store.test.mjs; Node only, no
// Playwright, no network, so the test runs anywhere `pnpm test` does.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT } from './lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const STORE_MANIFEST_PATH = path.join(here, 'store-manifest.json');
export const STORE_DIR = path.join(ROOT, 'apps/mobile/store/screenshots');
export const PERSONAS_PATH = path.join(ROOT, 'apps/demo/src/personas.ts');

export const STORE_LOCALES = ['en', 'he'];
export const STORE_STATUSES = ['planned', 'recorded'];

/**
 * The store sizes. `supportsTablet` is false in apps/mobile/app.json, so there is no iPad size. This table is the
 * one place to change a size (the consoles' required sizes are to be verified, T-1263). CSS size times `scale` is
 * the pixel size the console receives.
 */
export const SIZES = [
  { id: 'iphone-6.9', width: 440, height: 956, scale: 3, pixels: { width: 1320, height: 2868 } },
  { id: 'iphone-6.5', width: 414, height: 896, scale: 3, pixels: { width: 1242, height: 2688 } },
  { id: 'android-phone', width: 360, height: 640, scale: 3, pixels: { width: 1080, height: 1920 } },
];
const SIZE_IDS = SIZES.map((s) => s.id);

export const loadStoreManifest = (file = STORE_MANIFEST_PATH) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** `{locale}/{size}/{nn}-{screen}.png`, relative to the output directory. */
export const fileOf = (entry, sizeId) => `${entry.locale}/${sizeId}/${entry.name}.png`;

/** What is wrong with the store manifest, as sentences. Empty means it is sound. */
export function manifestProblems(manifest) {
  const out = [];
  const seen = new Set();
  const entries = manifest.entries ?? [];
  for (const e of entries) {
    const key = `${e.locale}/${e.name}`;
    if (seen.has(key)) out.push(`${key} is listed twice`);
    seen.add(key);
    if (!STORE_LOCALES.includes(e.locale)) out.push(`${key}: locale must be one of ${STORE_LOCALES.join(', ')}`);
    if (!/^\d\d-[a-z0-9]+(-[a-z0-9]+)*$/.test(e.name ?? '')) out.push(`${key}: name must look like nn-screen`);
    if (typeof e.route !== 'string' || !e.route.startsWith('/')) out.push(`${key}: route must be a path starting with /`);
    if (typeof e.waitFor !== 'string' || !e.waitFor) out.push(`${key}: waitFor (the screen's test id) is required`);
    if (!STORE_STATUSES.includes(e.status)) out.push(`${key}: status must be one of ${STORE_STATUSES.join(', ')}`);
    if (!Array.isArray(e.sizes) || e.sizes.length === 0) out.push(`${key}: sizes is required`);
    for (const s of e.sizes ?? []) if (!SIZE_IDS.includes(s)) out.push(`${key}: unknown size ${s}`);
  }
  const names = (locale) => entries.filter((e) => e.locale === locale).map((e) => e.name).join(',');
  if (names('en') === '' || names('en') !== names('he')) out.push('every screen must be in both languages: the en and he entries differ');
  return out;
}

/** The full names in `PERSONAS` (apps/demo/src/personas.ts): `{ key: 'dana', name: 'Dana Example', ... }`. */
export function personaNames(file = PERSONAS_PATH) {
  const src = fs.readFileSync(file, 'utf8');
  return [...src.matchAll(/\{\s*key:\s*'[a-z]+',\s*name:\s*'([^']+)'/g)].map((m) => m[1]);
}

const STAGING = /staging/i;
const LABELS = [
  [/simulator/i, 'the word "simulator"'],
  [/sandbox/i, 'the word "sandbox"'],
  [/\bdemo\b/i, 'the word "demo"'],
  [/test environment/i, 'the words "test environment"'],
  [STAGING, 'a staging host or label'],
];

/**
 * What a reader or a screen reader can get from the DOM: the text between tags plus the values of the attributes that
 * carry words (aria-label, title, alt, placeholder, value), with <script> and <style> removed. Hidden elements stay.
 * Other attributes (SVG path data, inline styles) are left out, because their digit runs are not copy.
 */
export function domWords(html) {
  const bare = (html ?? '').replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  const attrs = [...bare.matchAll(/\b(?:aria-label|title|alt|placeholder|value)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)].map((m) => m[1] ?? m[2]);
  const text = bare.replace(/<[^>]*>/g, ' ');
  return [text, ...attrs].join('\n');
}

/**
 * Why a page must not be shot, as sentences (empty means it may be). `text` is the page's visible text, `html` its DOM.
 * The label words, tokens, digit runs, seeded names and the run's own phone number are checked in the text and in the DOM
 * (`domWords`: aria-label, title, alt and hidden elements count). "staging" is checked in the text only: the DOM of a
 * staging build names its own host in links and asset URLs, which are not on the picture. A matched token, number or
 * phone is never echoed back.
 */
export function guardProblems({ text, html }, { names, phone }) {
  const out = [];
  const dom = html ?? '';
  const seen = text ?? '';
  const both = [seen, domWords(dom)];
  if (/dev-persona-bar/.test(dom)) out.push('the development persona bar is on the page');
  for (const n of names) if (both.some((t) => t.includes(n))) out.push(`a seeded persona name is on the page: ${n}`);
  for (const [re, what] of LABELS) {
    if (re === STAGING ? re.test(seen) : both.some((t) => re.test(t))) out.push(`the page shows ${what}`);
  }
  if (both.some((t) => /eyJ[\w-]{10,}\.[\w-]{10,}\./.test(t))) out.push('the page shows a token-shaped string');
  if (both.some((t) => /\b(?:\d[ -]?){13,19}\b/.test(t))) out.push('the page shows a run of 13 to 19 digits');
  if (phone) {
    const digits = phone.replace(/\D/g, '');
    const hit = both.some((t) => t.includes(phone) || (digits.length >= 4 && t.replace(/\D/g, '').includes(digits)));
    if (hit) out.push("the page shows the run's own phone number");
  }
  return out;
}

const STAGING_ROOT = 'staging.zuzime.com';
const LAUNCH_ROOT = 'zuzime.com';

/**
 * Why a `--base` or `--api` value is refused, as sentences: https and not on zuzime.com, or http://localhost. The
 * one exception is the staging allowlist, `staging.zuzime.com` and its subdomains (STAGING_DOMAIN in
 * apps/mobile/src/config.ts; docs/setup/deploy.md names app.staging, api-il.staging and the like). Production
 * (the apex, api, www, app, anything else under zuzime.com) is refused, so a new subdomain cannot slip through.
 */
export function targetProblems(value, flag) {
  if (typeof value !== 'string' || !value) return [`${flag} is required`];
  let url;
  try {
    url = new URL(value);
  } catch {
    return [`${flag} is not a URL`];
  }
  if (url.username || url.password) return [`${flag} must not carry credentials`];
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const onStaging = host === STAGING_ROOT || host.endsWith(`.${STAGING_ROOT}`);
  if ((host === LAUNCH_ROOT || host.endsWith(`.${LAUNCH_ROOT}`)) && !onStaging) return [`${flag} is a zuzime.com host that is not staging; the store screenshots never run against production`];
  if (url.protocol === 'http:' && host === 'localhost') return [];
  if (url.protocol === 'https:') return [];
  return [`${flag} must be an https URL, or http://localhost`];
}

/** The width and height in an image's PNG header, or undefined when it is not a PNG. */
export function pngSize(buffer) {
  if (buffer.length < 24 || buffer.readUInt32BE(0) !== 0x89504e47 || buffer.toString('ascii', 12, 16) !== 'IHDR') return undefined;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function pngsUnder(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else if (e.name.endsWith('.png')) out.push(path.relative(dir, path.join(d, e.name)).split(path.sep).join('/'));
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out.sort();
}

/**
 * The committed set against the manifest: every `recorded` entry has its file at the exact pixel size of its size
 * entry, and no other png is there (a `planned` entry's file counts as other). Passes while all are `planned`.
 */
export function committedProblems(manifest, dir = STORE_DIR) {
  const out = [];
  const expected = new Set();
  for (const e of manifest.entries ?? []) {
    if (e.status !== 'recorded') continue;
    for (const id of e.sizes) {
      const file = fileOf(e, id);
      expected.add(file);
      const target = path.join(dir, file);
      if (!fs.existsSync(target)) {
        out.push(`${file} is recorded but has no file`);
        continue;
      }
      const got = pngSize(fs.readFileSync(target));
      const want = SIZES.find((s) => s.id === id)?.pixels;
      if (!got) out.push(`${file} is not a PNG`);
      else if (want && (got.width !== want.width || got.height !== want.height)) out.push(`${file} is ${got.width}x${got.height} px, the size table says ${want.width}x${want.height}`);
    }
  }
  for (const f of pngsUnder(dir)) if (!expected.has(f)) out.push(`${f} is under apps/mobile/store/screenshots but not in the manifest as recorded`);
  return out;
}
