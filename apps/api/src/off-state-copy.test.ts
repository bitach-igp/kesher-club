// T-1409 (TST-AUTH-004, TST-WAL-015, TST-PAY-004): an off-state API message (problem `detail`) states a
// plain fact and never promises "yet" or "soon" (phase-1-decisions E1, T-1273). Source guard, built like
// apps/mobile/src/i18n.dead-ends.test.ts: a pure character scanner over the non-test sources of apps/api
// and apps/worker, with a planted self-test so the scanner itself cannot rot.
//   R1: new DomainError('FEATURE_OFF', message) whose message (literal or same-file const) says yet/soon.
//   R2: any new DomainError(code, literal) whose literal says soon.
//   R3: any string or template literal outside comments matching "not available ... yet" (wrappers such
//       as bad(...) and unavailable(...)).
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

interface Literal {
  idx: number;
  value: string;
}

const REGEX_PREV = '(,=:[!&|?{};+-*%<>~^';
const REGEX_WORDS = new Set(['return', 'typeof', 'case', 'in', 'of', 'void', 'delete', 'throw', 'yield', 'await']);

// Strips comments (kept as spaces, newlines kept, so indexes and line numbers stay right) and collects
// every string and template literal. Template interpolations are scanned as code and appear as `${}`.
function scan(text: string): { stripped: string; literals: Literal[] } {
  const out = text.split('');
  const literals: Literal[] = [];
  const len = text.length;
  let i = 0;

  const quoted = (): void => {
    const start = i;
    const q = text[i]!;
    i++;
    let value = '';
    while (i < len && text[i] !== q && text[i] !== '\n') {
      if (text[i] === '\\') {
        value += text.slice(i, i + 2);
        i += 2;
      } else value += text[i++];
    }
    i++;
    literals.push({ idx: start, value });
  };

  const template = (): void => {
    const start = i;
    i++;
    let value = '';
    while (i < len && text[i] !== '`') {
      if (text[i] === '\\') {
        value += text.slice(i, i + 2);
        i += 2;
      } else if (text[i] === '$' && text[i + 1] === '{') {
        i += 2;
        value += '${}';
        code(true);
      } else value += text[i++];
    }
    i++;
    literals.push({ idx: start, value });
  };

  const regex = (): void => {
    i++;
    while (i < len && text[i] !== '\n') {
      const c = text[i]!;
      if (c === '\\') i += 2;
      else if (c === '[') {
        i++;
        while (i < len && text[i] !== ']' && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
        i++;
      } else if (c === '/') {
        i++;
        break;
      } else i++;
    }
    while (i < len && /[a-z]/i.test(text[i]!)) i++;
  };

  function code(inInterpolation: boolean): void {
    let depth = 0;
    let prev = '';
    let prevWord = '';
    while (i < len) {
      const c = text[i]!;
      const n = text[i + 1];
      if (c === '/' && n === '/') {
        while (i < len && text[i] !== '\n') out[i++] = ' ';
        continue;
      }
      if (c === '/' && n === '*') {
        const end = text.indexOf('*/', i + 2);
        const stop = end < 0 ? len : end + 2;
        for (; i < stop; i++) if (text[i] !== '\n') out[i] = ' ';
        continue;
      }
      if (c === "'" || c === '"') {
        quoted();
        prev = c;
        prevWord = '';
        continue;
      }
      if (c === '`') {
        template();
        prev = c;
        prevWord = '';
        continue;
      }
      if (c === '/') {
        if (prev === '' || REGEX_PREV.includes(prev) || REGEX_WORDS.has(prevWord)) regex();
        else i++;
        prev = 'x';
        prevWord = '';
        continue;
      }
      if (/[\w$]/.test(c)) {
        let w = '';
        while (i < len && /[\w$]/.test(text[i]!)) w += text[i++];
        prev = 'a';
        prevWord = w;
        continue;
      }
      if (inInterpolation) {
        if (c === '{') depth++;
        else if (c === '}') {
          if (depth === 0) {
            i++;
            return;
          }
          depth--;
        }
      }
      if (!/\s/.test(c)) {
        prev = c;
        prevWord = '';
      }
      i++;
    }
  }

  code(false);
  return { stripped: out.join(''), literals };
}

const YET_SOON = /\b(yet|soon)\b/i;
const SOON = /\bsoon\b/i;
const NOT_AVAILABLE_YET = /not available\b[^'"`]*\byet\b/i;

function offStateOffenders(files: { path: string; text: string }[]): string[] {
  const found: string[] = [];
  for (const { path, text } of files) {
    const { stripped, literals } = scan(text);
    const at = new Map(literals.map((l) => [l.idx, l]));
    const lineOf = (idx: number): number => stripped.slice(0, idx).split('\n').length;
    const covered = new Set<number>();
    const reported = new Set<number>();

    const messageAt = (pos: number): Literal | undefined => {
      const direct = at.get(pos);
      if (direct) return direct;
      const id = /^[A-Za-z_$][\w$]*/.exec(stripped.slice(pos))?.[0];
      if (!id) return undefined;
      const decl = new RegExp(`\\bconst\\s+${id.replace(/\$/g, '\\$')}\\s*(?::[^=]+)?=\\s*`).exec(stripped);
      return decl ? at.get(decl.index + decl[0].length) : undefined;
    };

    for (const m of stripped.matchAll(/new\s+DomainError\(\s*(['"`])FEATURE_OFF\1\s*,\s*/g)) {
      const msg = messageAt(m.index + m[0].length);
      if (!msg) continue;
      if (YET_SOON.test(msg.value)) {
        covered.add(msg.idx);
        reported.add(m.index);
        found.push(`${path}:${lineOf(m.index)} (R1)`);
      }
    }
    for (const m of stripped.matchAll(/new\s+DomainError\(\s*[^,()]+,\s*/g)) {
      if (reported.has(m.index)) continue;
      const msg = messageAt(m.index + m[0].length);
      if (!msg) continue;
      if (SOON.test(msg.value)) {
        covered.add(msg.idx);
        found.push(`${path}:${lineOf(m.index)} (R2)`);
      }
    }
    for (const l of literals) {
      if (!covered.has(l.idx) && NOT_AVAILABLE_YET.test(l.value)) found.push(`${path}:${lineOf(l.idx)} (R3)`);
    }
  }
  return found;
}

function sources(dir: string): { path: string; text: string }[] {
  const files: { path: string; text: string }[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'node_modules') walk(p);
      } else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts')) files.push({ path: p, text: readFileSync(p, 'utf8') });
    }
  };
  walk(dir);
  return files;
}

describe('off-state messages promise nothing (T-1409)', () => {
  it('no API or worker source says "yet" or "soon" in an off-state message', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const root = join(here, '..', '..');
    const files = [...sources(here), ...sources(join(root, 'worker', 'src'))].map((f) => ({ ...f, path: relative(root, f.path) }));
    expect(files.length).toBeGreaterThan(100);
    expect(offStateOffenders(files)).toEqual([]);
  });

  it('planted offences are each reported under their rule', () => {
    const planted: [string, string][] = [
      ["throw new DomainError('FEATURE_OFF', 'Planted is not enabled yet');", 'R1'],
      ['throw new DomainError(\'FEATURE_OFF\', `${x} are not open yet`);', 'R1'],
      ["const MSG = 'Planted later yet';\nthrow new DomainError('FEATURE_OFF', MSG);", 'R1'],
      ["throw new DomainError('VALIDATION_FAILED', 'Back soon');", 'R2'],
      ["throw bad('f', 'planted is not available yet; send x');", 'R3'],
      ["throw new DomainError(\n  'FEATURE_OFF',\n  'Planted split is not enabled yet',\n);", 'R1'],
      ["throw new DomainError('FEATURE_OFF', `The KYB is ${status.replace(/_/g, ' ')}: ${c} are not open yet`, { kyb: status });", 'R1'],
      ["const u = 'https://example.test/x'; const m = 'planted is not available yet';", 'R3'],
    ];
    for (const [text, rule] of planted) {
      expect(offStateOffenders([{ path: 'planted.ts', text }]), text).toEqual([`planted.ts:${text.startsWith('const MSG') ? 2 : 1} (${rule})`]);
    }
  });

  it('a clean sample reports nothing', () => {
    const text = [
      "throw new DomainError('VALIDATION_FAILED', 'The student has not joined yet');",
      '// not available yet',
      '/* soon, not available yet */',
      "throw new DomainError('FEATURE_OFF', 'Funding links are not available');",
      "throw new DomainError('FEATURE_OFF', `The KYB is ${status.replace(/_/g, ' ')}: ${c} are not open`, { kyb: status });",
    ].join('\n');
    expect(offStateOffenders([{ path: 'clean.ts', text }])).toEqual([]);
  });
});
