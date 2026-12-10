// T-1434: apps/api and apps/worker build a PGlite schema in `beforeAll` (createTestDatabase), which a loaded runner can push past vitest's
// default 10 s hook timeout. Their vitest configs raise hookTimeout to at least 60 s, change nothing else (no include, pool or environment
// override, so CI's `vitest run .pg.test.ts` still filters the same files), and leave testTimeout alone. Run by the root `pnpm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

for (const app of ['api', 'worker']) {
  test(`apps/${app} vitest config sets hookTimeout to at least 60 000 and nothing else`, () => {
    const text = fs.readFileSync(path.join(root, 'apps', app, 'vitest.config.ts'), 'utf8');
    const code = text.replace(/^\s*\/\/.*$/gm, '');
    const m = /hookTimeout:\s*([\d_]+)/.exec(code);
    assert.ok(m, 'hookTimeout is set');
    assert.ok(Number(m[1].replaceAll('_', '')) >= 60_000, `hookTimeout is ${m[1]}`);
    assert.doesNotMatch(code, /\b(include|exclude|pool|environment|testTimeout|poolOptions|fileParallelism|projects|workspace)\b/);
  });
}
