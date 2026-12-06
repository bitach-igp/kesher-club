#!/usr/bin/env node
// T-1182: create the autopilot GitHub App through GitHub's manifest flow, on the owner's PC.
//
//   node tools/github-app.mjs --org bitach-igp --name zuz-autopilot --key-out <path outside the repo>
//
// It serves one local page that posts a manifest to GitHub's "new app" screen; an org admin clicks
// "Create GitHub App"; GitHub redirects back here with a one-time code, which is exchanged for the
// app's id, slug and private key. The key goes only to --key-out (never stdout, never the repo);
// stdout gets the id, slug, bot login, key file name, key fingerprint and the install URL. Node >= 22, no deps.
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync, chmodSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import { setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

// Least privilege for the autopilot orchestrator (T-0098): push branches, open/merge PRs, post the
// `autopilot/review` status, open main-audit issues, read check runs. No webhook, no events.
export const PERMISSIONS = Object.freeze({
  contents: 'write',
  pull_requests: 'write',
  statuses: 'write',
  issues: 'write',
  checks: 'read',
  metadata: 'read',
});

export function buildManifest({ name, org, port }) {
  if (!/^[a-z0-9][a-z0-9-]{0,33}$/.test(name)) throw new Error(`invalid app name: ${name}`);
  return {
    name,
    url: `https://github.com/${org}/zuzime`,
    hook_attributes: { url: `https://github.com/${org}/zuzime`, active: false },
    redirect_url: `http://127.0.0.1:${port}/callback`,
    public: false,
    default_permissions: { ...PERMISSIONS },
    default_events: [],
  };
}

// The key must live outside the repository so no commit, handoff result or worktree can carry it.
export function checkKeyPath(keyOut, repoRoot = REPO_ROOT) {
  if (!keyOut) throw new Error('--key-out is required');
  const abs = resolve(keyOut);
  const rel = relative(repoRoot, abs);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
    throw new Error(`--key-out must be outside the repository (${repoRoot})`);
  }
  if (existsSync(abs)) throw new Error(`refusing to overwrite an existing key file: ${abs}`);
  return abs;
}

export function fingerprint(pem) {
  return `sha256:${createHash('sha256').update(pem).digest('hex')}`;
}

const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function formPage({ org, manifest, state }) {
  const action = `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new?state=${state}`;
  return `<!doctype html><meta charset="utf-8"><title>Create ${escapeHtml(manifest.name)}</title>
<form id="f" method="post" action="${escapeHtml(action)}">
<input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">
<p>Creating the <b>${escapeHtml(manifest.name)}</b> GitHub App for <b>${escapeHtml(org)}</b>.</p>
<button type="submit">Continue to GitHub</button></form>
<script>document.getElementById('f').submit()</script>`;
}

export async function convert(code, fetchImpl = fetch) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(code)) throw new Error('invalid code');
  const res = await fetchImpl(`https://api.github.com/app-manifests/${code}/conversions`, {
    method: 'POST',
    headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
  });
  if (res.status !== 201) throw new Error(`conversion failed: HTTP ${res.status}`);
  const body = await res.json();
  if (!body?.id || !body?.slug || !body?.pem) throw new Error('conversion answer is missing id, slug or pem');
  return body;
}

export function summary(app, keyPath) {
  return {
    app_id: app.id,
    slug: app.slug,
    bot_login: `${app.slug}[bot]`,
    owner: app.owner?.login ?? null,
    permissions: app.permissions ?? null,
    key_file: basename(keyPath),
    key_fingerprint: fingerprint(app.pem),
    install_url: `https://github.com/apps/${app.slug}/installations/new`,
  };
}

function parseArgs(argv) {
  const out = { org: 'bitach-igp', name: 'zuz-autopilot', port: 3917, keyOut: undefined };
  for (let i = 0; i < argv.length; i += 2) {
    const [k, v] = [argv[i], argv[i + 1]];
    if (k === '--org') out.org = v;
    else if (k === '--name') out.name = v;
    else if (k === '--port') out.port = Number(v);
    else if (k === '--key-out') out.keyOut = v;
    else throw new Error(`unknown argument: ${k}`);
  }
  return out;
}

export function writeKey(keyPath, pem) {
  writeFileSync(keyPath, pem, { mode: 0o600, flag: 'wx' });
  try { chmodSync(keyPath, 0o600); } catch { /* Windows: the handoff step sets the ACL */ }
}

// One request handler for the local server, with its effects injected so tests can drive it.
export function makeHandler({ org, manifest, state, port, keyPath, convertImpl = convert, writeKeyImpl = writeKey, onDone, onError }) {
  const host = `127.0.0.1:${port}`;
  return async (req, res) => {
    // Only the loopback host: a page on another origin that rebinds DNS to 127.0.0.1 is refused.
    if (req.headers?.host !== host) return void res.writeHead(421).end();
    const url = new URL(req.url ?? '/', `http://${host}`);
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(formPage({ org, manifest, state }));
      return;
    }
    if (url.pathname !== '/callback') return void res.writeHead(404).end();
    try {
      if (url.searchParams.get('state') !== state) throw new Error('state mismatch');
      const app = await convertImpl(url.searchParams.get('code') ?? '');
      writeKeyImpl(keyPath, app.pem);
      const info = summary(app, keyPath);
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
        .end(`Created ${info.slug} (id ${info.app_id}). Next: install it on zuzime only:\n${info.install_url}\n`);
      onDone(info);
    } catch (err) {
      res.writeHead(400, { 'content-type': 'text/plain' }).end(String(err.message));
      onError(err);
    }
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const keyPath = checkKeyPath(args.keyOut);
  const manifest = buildManifest(args);
  const state = randomBytes(16).toString('hex');
  const done = new Promise((resolveDone, rejectDone) => {
    let server;
    const finish = (fn) => (v) => { server.close(); fn(v); };
    server = createServer(makeHandler({
      org: args.org, manifest, state, port: args.port, keyPath,
      onDone: finish(resolveDone), onError: finish(rejectDone),
    }));
    server.listen(args.port, '127.0.0.1', () => {
      console.error(`Open http://127.0.0.1:${args.port}/ in a browser signed in as a ${args.org} owner, then click "Create GitHub App".`);
    });
    setTimeout(() => { server.close(); rejectDone(new Error('timed out after 15 minutes')); }, 15 * 60_000).unref();
  });
  console.log(JSON.stringify(await done, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(`github-app: ${err.message}`); process.exit(1); });
}
