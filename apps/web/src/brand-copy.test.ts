// T-1191 (REQ-CRD-011, TST-CRD-011): the web copy shows the Zuz brand and never names the banking provider.
// The provider's name is allowed in code, logs and docs/ only; the allowlist below is a path list, so a new use is a visible edit.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COPY } from './copy.ts';

const PROVIDER = /crowded/i;
const ALLOWED_PATHS: readonly string[] = [];

describe('web branding guard (T-1191)', () => {
  it('no English or Hebrew web string names the provider, and the brand is Zuz in both', () => {
    for (const lang of ['en', 'he'] as const) {
      expect(COPY[lang].brand).toBe('Zuz');
      const hits = Object.entries(COPY[lang])
        .filter(([, v]) => PROVIDER.test(v))
        .map(([k]) => `${lang}:${k}`);
      expect(hits).toEqual([]);
    }
  });

  it('the scan catches the name in any case', () => {
    for (const bad of ['Crowded', 'CROWDED', 'crowded']) expect(PROVIDER.test(bad)).toBe(true);
  });

  it('no page-building source outside the path allowlist mentions the provider', () => {
    const dir = import.meta.dirname;
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !ALLOWED_PATHS.includes(f));
    expect(files.length).toBeGreaterThan(3);
    expect(files.filter((f) => PROVIDER.test(readFileSync(join(dir, f), 'utf8')))).toEqual([]);
  });
});
