// T-1263: store-size screenshots of the member web build, in English and Hebrew (docs/setup/screenshots.md,
// "Store screenshots"). Run it by hand against a staging or local web build; it never runs against production and
// contacts no store. Playwright is the pre-installed one (`require('playwright')`).
//
//   STORE_PHONE=<phone> STORE_OTP_CODE=<code> node tools/screenshots/store.mjs --base <web build URL> --api <API URL, checked for safety only, not contacted> --out <dir>
//
// The one-time code and the phone number come from the environment, never an argument, and are never printed. The
// sizes, the label guard and the target guard are in store-lib.mjs, which store.test.mjs covers.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ROOT } from './lib.mjs';
import { SIZES, fileOf, guardProblems, loadStoreManifest, manifestProblems, personaNames, targetProblems } from './store-lib.mjs';

/* global document, history, dispatchEvent, PopStateEvent -- these run inside the browser page (page.evaluate) */
const require = createRequire(import.meta.url);
const log = (line) => process.stdout.write(`${line}\n`);
const fail = (message) => {
  process.stderr.write(`store.mjs: ${message}\n`);
  process.exit(1);
};

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

const base = arg('--base');
const api = arg('--api');
const out = arg('--out');
const problems = [...targetProblems(base, '--base'), ...targetProblems(api, '--api'), ...(out ? [] : ['--out is required'])];
const otp = process.env.STORE_OTP_CODE;
const phone = process.env.STORE_PHONE;
if (!otp || !/^\d{6}$/.test(otp)) problems.push('STORE_OTP_CODE must be set in the environment to the 6-digit one-time code');
if (!phone) problems.push('STORE_PHONE must be set in the environment to the phone number that receives the code');
if (problems.length) fail(problems.join('; '));

const outDir = path.resolve(out);
if (outDir === path.join(ROOT, 'handoff/done') || outDir.startsWith(path.join(ROOT, 'handoff/done') + path.sep)) fail('--out must not be under handoff/done');

const manifest = loadStoreManifest();
const manifestIssues = manifestProblems(manifest);
if (manifestIssues.length) fail(`the store manifest is not sound: ${manifestIssues.join('; ')}`);
const names = personaNames();
const sizeOf = (id) => SIZES.find((s) => s.id === id);
const { chromium } = require('playwright');

const settle = (page, ms = 600) => page.evaluate(() => document.fonts.ready).then(() => page.waitForTimeout(ms));

/** A context at the store scale for a locale, with a virtual authenticator, so a passkey can be made and used. */
async function openContext(browser, locale, size) {
  const context = await browser.newContext({
    viewport: { width: size.width, height: size.height },
    deviceScaleFactor: size.scale,
    locale: locale === 'he' ? 'he-IL' : 'en-US',
    timezoneId: 'Asia/Jerusalem',
    colorScheme: 'light',
  });
  const page = await context.newPage();
  page.on('pageerror', (err) => log(`  page error (${err.name || 'Error'})`));
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return { context, page, cdp, authenticatorId };
}

/** Signs a fresh account up: phone, the one-time code, a passkey, consent, the profile. The account is the run's own. */
async function signUp(page) {
  await page.goto(base, { timeout: 120_000 });
  await page.getByTestId('signin-to-signup').click({ timeout: 120_000 });
  await page.getByTestId('signin-phone').fill(phone);
  await page.getByTestId('signin-send-code').click();
  await page.getByTestId('screen-verify').waitFor({ timeout: 60_000 });
  await page.getByTestId('otp').first().click();
  await page.keyboard.type(otp, { delay: 40 });
  await page.getByTestId('verify-submit').click();
  await page.getByTestId('enrol-create').click({ timeout: 60_000 });
  await page.getByTestId('screen-consent').waitFor({ timeout: 60_000 });
  const toggles = page.locator('[data-testid^="consent-accept-"]');
  for (let i = 0; i < (await toggles.count()); i++) await toggles.nth(i).click();
  await page.getByTestId('consent-continue').click();
  await page.locator('[data-testid^="screen-profile"]').first().waitFor({ timeout: 60_000 });
  const category = page.locator('[data-testid^="profile-category-"]').first();
  if (await category.count()) {
    await category.click();
    await page.getByTestId('profile-program').fill('Gap year');
    await page.getByTestId('profile-connection').fill('Family and friends');
    await page.getByTestId('profile-save').click();
  } else {
    await page.getByTestId('profile-continue-without').click();
  }
  await page.locator('[data-testid="screen-intent"], [data-testid="screen-home"]').first().waitFor({ timeout: 60_000 });
}

/** Opens a route inside the app with no reload, so the in-memory session stays (the way record.mjs does). */
const goInApp = (page, to) =>
  page.evaluate((pathname) => {
    history.pushState({}, '', pathname);
    dispatchEvent(new PopStateEvent('popstate', { state: {} }));
  }, to);

/** Refuses the shot when the guard finds a label, a name, a token or a card-like number; otherwise writes it at the exact size. */
async function shoot(page, entry, size) {
  await page.locator(`[data-testid^="${entry.waitFor}"]`).first().waitFor({ timeout: 60_000 });
  await settle(page);
  const text = await page.evaluate(() => document.body.innerText);
  const html = await page.evaluate(() => document.documentElement.outerHTML);
  const refused = guardProblems({ text, html }, { names, phone });
  const file = fileOf(entry, size.id);
  if (refused.length) throw new Error(`${file}: not taking it: ${refused.join('; ')}`);
  const buffer = await page.screenshot({ animations: 'disabled' });
  const w = buffer.readUInt32BE(16);
  const h = buffer.readUInt32BE(20);
  if (w !== size.pixels.width || h !== size.pixels.height) throw new Error(`${file}: the shot is ${w}x${h} px, the size table says ${size.pixels.width}x${size.pixels.height}`);
  const target = path.join(outDir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, buffer);
  log(`  took ${file}  (${w}x${h} px)`);
}

const entriesOf = (locale) => manifest.entries.filter((e) => e.locale === locale);

let browser;
try {
  browser = await chromium.launch();

  // The sign-in screen is shot signed out, in a fresh context for each language and size.
  for (const locale of ['en', 'he']) {
    for (const entry of entriesOf(locale).filter((e) => e.route === '/sign-in')) {
      for (const id of entry.sizes) {
        const size = sizeOf(id);
        const { context, page } = await openContext(browser, locale, size);
        await page.goto(base, { timeout: 120_000 });
        await shoot(page, entry, size);
        await context.close();
      }
    }
  }

  // One sign-up per run: the one-time code is single use. The passkey it makes signs the Hebrew context in.
  log('Signing up a fresh account...');
  const first = await openContext(browser, 'en', SIZES[0]);
  await signUp(first.page);
  const { credentials } = await first.cdp.send('WebAuthn.getCredentials', { authenticatorId: first.authenticatorId });

  for (const locale of ['en', 'he']) {
    let session = first;
    if (locale === 'he') {
      session = await openContext(browser, 'he', SIZES[0]);
      for (const credential of credentials) await session.cdp.send('WebAuthn.addCredential', { authenticatorId: session.authenticatorId, credential });
      await session.page.goto(base, { timeout: 120_000 });
      await session.page.getByTestId('signin-passkey').click({ timeout: 120_000 });
      await session.page.locator('[data-testid="screen-intent"], [data-testid="screen-home"]').first().waitFor({ timeout: 60_000 });
    }
    for (const id of SIZES.map((s) => s.id)) {
      const size = sizeOf(id);
      await session.page.setViewportSize({ width: size.width, height: size.height });
      for (const entry of entriesOf(locale).filter((e) => e.route !== '/sign-in' && e.sizes.includes(id))) {
        await goInApp(session.page, entry.route);
        await shoot(session.page, entry, size);
      }
    }
    await session.context.close();
  }
  log('Done. Nothing was committed; review the pictures, then see T-1264.');
} catch (err) {
  process.stderr.write(`store.mjs: ${err instanceof Error ? err.message : 'failed'}\n`);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => undefined);
}
