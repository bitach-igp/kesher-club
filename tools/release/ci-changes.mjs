#!/usr/bin/env node
// Path-scoped CI (T-1202): which .github/workflows/ci.yml jobs a change can affect. The `changes` job pipes
// `git diff --name-only` into this script and appends its `key=value` lines to $GITHUB_OUTPUT; the other jobs gate on them.
// The rules mirror the local stand-in runner used while Actions minutes ran out. Fail safe: an empty or unreadable list,
// `--all` or any change to ci.yml or this script turns every job on. Any other non-docs path (root config such as
// tsconfig*, turbo.json, eslint.config.js, .nvmrc) runs the full checks, semgrep and audit.
// Usage: git diff --name-only A B | node tools/release/ci-changes.mjs   or   node tools/release/ci-changes.mjs --all
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const CI_WORKFLOW = '.github/workflows/ci.yml';
/** What the `changes` step itself runs: a change to either must not judge itself, so it runs everything (the step checks too). */
export const SELF = [CI_WORKFLOW, 'tools/release/ci-changes.mjs'];
/** Specs, docs, desktop handoff requests and Markdown anywhere: only `pnpm lint` and `pnpm trace` read them. */
export const DOCS = /^(specs\/|docs\/|handoff\/)|\.md$/;
/** The inputs of the real-Postgres job: migrations, the code the *.pg.test.ts suites run, dependencies, flags. */
export const POSTGRES = /^(db\/|apps\/api\/|apps\/worker\/|packages\/|package\.json$|pnpm-lock\.yaml$|pnpm-workspace\.yaml$|config\/)/;
/** The contract and the Spectral ruleset the openapi job lints it with. */
export const OPENAPI = /^(contracts\/|\.spectral\.yaml$)/;
/** terraform + tfsec: the Terraform itself, and any workflow (they deploy it). */
export const INFRA = /^(infra\/|\.github\/)/;

export const OUTPUTS = ['everything', 'docs_only', 'code', 'postgres', 'openapi', 'infra'];

const all = () => ({ everything: true, docs_only: false, code: true, postgres: true, openapi: true, infra: true });

/** @param {string[]} files repository-relative paths, as `git diff --name-only` prints them */
export function classify(files) {
  const list = files.map((f) => f.trim()).filter(Boolean);
  if (list.length === 0 || list.some((f) => SELF.includes(f))) return all();
  const docsOnly = list.every((f) => DOCS.test(f));
  // A docs-only change runs no other job, even when a Markdown file sits under db/ or contracts/.
  const any = (re) => !docsOnly && list.some((f) => re.test(f));
  return {
    everything: false,
    docs_only: docsOnly,
    code: !docsOnly,
    postgres: any(POSTGRES),
    openapi: any(OPENAPI),
    infra: any(INFRA),
  };
}

/** `key=value` lines in OUTPUTS order, the $GITHUB_OUTPUT format. */
export const format = (result) => OUTPUTS.map((k) => `${k}=${result[k]}`).join('\n');

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = process.argv.includes('--all') ? all() : classify(fs.readFileSync(0, 'utf8').split('\n'));
  process.stdout.write(`${format(result)}\n`);
}
