// T-1263: the pure parts of the store-size screenshot mode (store-lib.mjs). No browser, no network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  SIZES,
  STORE_DIR,
  committedProblems,
  fileOf,
  guardProblems,
  loadStoreManifest,
  manifestProblems,
  personaNames,
  targetProblems,
} from './store-lib.mjs';

const clean = { text: 'Welcome to Zuz. Sign in with passkey.', html: '<div data-testid="screen-signin">Welcome</div>' };

/** A minimal PNG: the signature and an IHDR with the size, which is all the committed-set check reads. */
const png = (width, height) => {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
};

test('the size table: iPhone 6.9 and 6.5 inch and an Android phone, all at 3x, no iPad', () => {
  const by = Object.fromEntries(SIZES.map((s) => [s.id, s]));
  assert.deepEqual(Object.keys(by).sort(), ['android-phone', 'iphone-6.5', 'iphone-6.9']);
  assert.deepEqual([by['iphone-6.9'].width, by['iphone-6.9'].height, by['iphone-6.9'].scale], [440, 956, 3]);
  assert.deepEqual([by['iphone-6.5'].width, by['iphone-6.5'].height, by['iphone-6.5'].scale], [414, 896, 3]);
  assert.deepEqual([by['android-phone'].width, by['android-phone'].height, by['android-phone'].scale], [360, 640, 3]);
  assert.deepEqual([by['iphone-6.9'].pixels.width, by['iphone-6.9'].pixels.height], [1320, 2868]);
  assert.deepEqual([by['iphone-6.5'].pixels.width, by['iphone-6.5'].pixels.height], [1242, 2688]);
  assert.deepEqual([by['android-phone'].pixels.width, by['android-phone'].pixels.height], [1080, 1920]);
  for (const s of SIZES) assert.deepEqual([s.width * s.scale, s.height * s.scale], [s.pixels.width, s.pixels.height]);
  assert.equal(JSON.parse(fs.readFileSync(new URL('../../apps/mobile/app.json', import.meta.url), 'utf8')).expo.ios.supportsTablet, false);
});

test('the committed manifest is sound and holds the phase 1 set in both languages at every size', () => {
  const m = loadStoreManifest();
  assert.deepEqual(manifestProblems(m), []);
  const screens = ['sign-in', 'consent', 'profile', 'intent', 'home', 'request-link', 'invite', 'help', 'close-account'];
  for (const locale of ['en', 'he']) {
    const mine = m.entries.filter((e) => e.locale === locale);
    assert.deepEqual(mine.map((e) => e.name.replace(/^\d\d-/, '')), screens);
    for (const e of mine) assert.deepEqual(e.sizes, SIZES.map((s) => s.id));
  }
  assert.equal(fileOf(m.entries[0], 'iphone-6.9'), 'en/iphone-6.9/01-sign-in.png');
});

test('manifestProblems reports a missing locale, an unknown size, a bad name, a duplicate and a bad status', () => {
  const m = loadStoreManifest();
  const he = m.entries.filter((e) => e.locale === 'he');
  assert.ok(manifestProblems({ ...m, entries: m.entries.filter((e) => e.locale === 'en') }).some((p) => /both languages/.test(p)));
  assert.ok(manifestProblems({ ...m, entries: [{ ...m.entries[0], sizes: ['ipad'] }, ...m.entries.slice(1)] }).some((p) => /size/.test(p)));
  assert.ok(manifestProblems({ ...m, entries: [{ ...m.entries[0], name: 'Sign In' }, ...m.entries.slice(1)] }).some((p) => /name/.test(p)));
  assert.ok(manifestProblems({ ...m, entries: [...m.entries, he[0]] }).some((p) => /twice/.test(p)));
  assert.ok(manifestProblems({ ...m, entries: [{ ...m.entries[0], status: 'done' }, ...m.entries.slice(1)] }).some((p) => /status/.test(p)));
});

test('the label guard passes a clean page', () => {
  assert.deepEqual(guardProblems(clean, { names: personaNames() }), []);
});

test('the label guard reads the seeded persona names from apps/demo/src/personas.ts', () => {
  const names = personaNames();
  assert.ok(names.includes('Dana Example') && names.includes('Shimon Example'));
  assert.ok(names.length >= 10);
});

test('the label guard refuses the persona bar, a seeded name, and each development label', () => {
  const names = personaNames();
  const refused = (page) => guardProblems({ ...clean, ...page }, { names });
  assert.equal(refused({ html: '<div data-testid="dev-persona-bar"></div>' }).length, 1);
  assert.equal(refused({ html: '<div testID="dev-persona-bar"></div>' }).length, 1);
  assert.equal(refused({ text: 'Hello Dana Example' }).length, 1);
  assert.equal(refused({ html: '<b>Maya Example</b>' }).length, 1);
  for (const word of ['Simulator', 'sandbox', 'Demo', 'Test environment', 'SIMULATOR identity provider']) {
    assert.equal(refused({ text: `Banner: ${word}` }).length, 1, word);
  }
  assert.equal(refused({ text: 'Open staging.zuzime.com' }).length, 1);
  assert.equal(refused({ text: 'Staging build' }).length, 1);
  assert.equal(refused({ text: 'token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig' }).length, 1);
  assert.equal(refused({ text: 'Card 4111 1111 1111 1111' }).length, 1);
  assert.equal(refused({ text: 'Ref 1234567890123' }).length, 1);
  assert.equal(refused({ text: 'Ref 123456789012' }).length, 0);
  assert.equal(refused({ text: 'Demonstrate' }).length, 0);
});

test('the label guard does not echo the matched secret', () => {
  const out = guardProblems({ ...clean, text: 'Card 4111 1111 1111 1111' }, { names: [] }).join(' ');
  assert.ok(!out.includes('4111'));
});

test('the target guard: https and not production, or http://localhost', () => {
  assert.deepEqual(targetProblems('https://app.staging.zuzime.com', '--base'), []);
  assert.deepEqual(targetProblems('https://api-il.staging.zuzime.com', '--api'), []);
  assert.deepEqual(targetProblems('http://localhost:8081', '--base'), []);
  assert.deepEqual(targetProblems('http://localhost', '--base'), []);
  const bads = [
    'https://zuzime.com',
    'https://zuzime.com/home',
    'https://ZUZIME.com',
    'https://zuzime.com.',
    'https://zuzime.com:443',
    'https://api.zuzime.com',
    'https://api.zuzime.com./',
    'http://zuzime.com',
    'http://app.staging.zuzime.com',
    'http://127.0.0.1:8081',
    'http://localhost.evil.example',
    'https://user:pw@app.staging.zuzime.com',
    'ftp://localhost',
    'not a url',
    '',
    undefined,
  ];
  for (const bad of bads) assert.ok(targetProblems(bad, '--base').length > 0, String(bad));
});

test('the committed set passes while every entry is planned, and the folder may be absent', () => {
  const m = loadStoreManifest();
  assert.ok(m.entries.every((e) => e.status === 'planned'));
  assert.deepEqual(committedProblems(m, STORE_DIR), []);
  assert.deepEqual(committedProblems(m, path.join(os.tmpdir(), 'no-such-store-dir-t1263')), []);
});

test('the committed set: a recorded entry needs its file at the exact pixel size, and no other png may be there', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-shots-'));
  try {
    const m = loadStoreManifest();
    const one = { ...m.entries[0], status: 'recorded', sizes: ['iphone-6.9'] };
    const manifest = { ...m, entries: [one] };
    assert.deepEqual(committedProblems(manifest, dir), [`${fileOf(one, 'iphone-6.9')} is recorded but has no file`]);
    const target = path.join(dir, fileOf(one, 'iphone-6.9'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, png(1320, 2868));
    assert.deepEqual(committedProblems(manifest, dir), []);
    fs.writeFileSync(target, png(1242, 2688));
    assert.deepEqual(committedProblems(manifest, dir), [`${fileOf(one, 'iphone-6.9')} is 1242x2688 px, the size table says 1320x2868`]);
    fs.writeFileSync(target, png(1320, 2868));
    fs.mkdirSync(path.join(dir, 'en/android-phone'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'en/android-phone/09-stray.png'), png(1080, 1920));
    assert.deepEqual(committedProblems(manifest, dir), ['en/android-phone/09-stray.png is under apps/mobile/store/screenshots but not in the manifest as recorded']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a planned entry that already has a file is reported, so a stale picture cannot hide', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-shots-'));
  try {
    const m = loadStoreManifest();
    const one = { ...m.entries[0], sizes: ['iphone-6.9'] };
    const target = path.join(dir, fileOf(one, 'iphone-6.9'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, png(1320, 2868));
    assert.equal(committedProblems({ ...m, entries: [one] }, dir).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the label guard reads the DOM too: aria-label, title, alt, hidden elements; scripts and styles are ignored', () => {
  const names = personaNames();
  const refused = (html, text = 'Welcome') => guardProblems({ text, html }, { names });
  for (const word of ['Simulator', 'sandbox', 'Demo', 'Test environment']) {
    assert.equal(refused(`<button aria-label="${word} mode">x</button>`).length, 1, `aria-label ${word}`);
    assert.equal(refused(`<div title='${word}'></div>`).length, 1, `title ${word}`);
    assert.equal(refused(`<img alt="${word}">`).length, 1, `alt ${word}`);
    assert.equal(refused(`<div hidden style="display:none">${word}</div>`).length, 1, `hidden ${word}`);
  }
  assert.equal(refused('<span aria-label="eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig"></span>').length, 1);
  assert.equal(refused('<div hidden>4111 1111 1111 1111</div>').length, 1);
  assert.equal(refused('<img alt="1234567890123">').length, 1);
  assert.equal(refused('<span aria-label="Dana Example"></span>').length, 1);
  assert.equal(refused('<script>var mode="simulator"; var n=1234567890123456;</script><style>.demo{}</style><p>ok</p>').length, 0);
  assert.equal(refused('<svg><path d="M 0 0 10 10 20 20 30 30 40 40 50 50 60 60"/></svg>').length, 0);
});

test('"staging" is checked in the text only, so a staging build\'s own host in the DOM does not refuse it', () => {
  const names = [];
  assert.equal(guardProblems({ text: 'Welcome', html: '<a href="https://app.staging.zuzime.com/x">Welcome</a>' }, { names }).length, 0);
  assert.equal(guardProblems({ text: 'app.staging.zuzime.com', html: '' }, { names }).length, 1);
});

test('the run\'s own phone number is refused in text and DOM, in any form with the same digits, and not echoed', () => {
  const phone = '+972 54-123-4567';
  const refused = (page) => guardProblems({ text: 'Welcome', html: '', ...page }, { names: [], phone });
  assert.equal(refused({ text: `Code sent to ${phone}` }).length, 1);
  assert.equal(refused({ text: 'Code sent to 972541234567' }).length, 1);
  assert.equal(refused({ html: '<span aria-label="+972541234567"></span>' }).length, 1);
  assert.equal(refused({ html: '<p>972-54-123-4567</p>' }).length, 1);
  assert.equal(refused({ text: 'Call 0541112222' }).length, 0);
  const said = guardProblems({ text: `x ${phone}`, html: '' }, { names: [], phone }).join(' ');
  assert.ok(!said.includes('4567') && !said.includes('972'));
});

test('the target guard refuses zuzime.com and every subdomain except the staging ones', () => {
  const bads = ['https://www.zuzime.com', 'https://app.zuzime.com', 'https://api-il.zuzime.com', 'https://xstaging.zuzime.com', 'https://zuzime.com.'];
  for (const bad of bads) assert.ok(targetProblems(bad, '--base').length > 0, bad);
  for (const ok of ['https://staging.zuzime.com', 'https://app.staging.zuzime.com', 'https://api-il.staging.zuzime.com']) {
    assert.deepEqual(targetProblems(ok, '--api'), [], ok);
  }
});
