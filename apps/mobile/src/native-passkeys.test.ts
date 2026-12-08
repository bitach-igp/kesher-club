// T-1252: the phone's passkeys behind `Authenticator`. The native module is a fake that records what it is given and answers a canned
// WebAuthn JSON credential or throws the library's error objects; nothing here loads react-native-passkey.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { APP_ENVS } from '@zuz/domain';
import { STAGING_WEBCREDENTIALS } from '../app.config.ts';
import { expectedRpId, nativeAuthenticator, type NativePasskeyModule } from './native-passkeys.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(path.resolve(here, rel), 'utf8');

const STAGING = 'staging.zuzime.com';
const PROD = 'zuzime.com';

const creation = {
  challenge: 'Y2hhbGxlbmdl',
  rp: { id: STAGING, name: 'Zuz' },
  user: { id: 'dXNlci0x', name: 'noa@example.com', displayName: 'Noa' },
  pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
  timeout: 60_000,
  excludeCredentials: [{ type: 'public-key', id: 'b2xkLWNyZWQ' }],
  authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  attestation: 'none',
};
const request = { challenge: 'Y2hhbGxlbmdl', rpId: STAGING, timeout: 60_000, userVerification: 'required', allowCredentials: [] };

// The library's documented output shapes (PasskeyCreateResult, PasskeyGetResult).
const registered = {
  id: 'Y3JlZC0x',
  rawId: 'Y3JlZC0x',
  type: 'public-key',
  authenticatorAttachment: 'platform',
  response: { clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uY3JlYXRlIn0', attestationObject: 'o2NmbXRkbm9uZQ', transports: ['internal', 'hybrid'], publicKeyAlgorithm: -7, publicKey: 'MFkwEwYH', authenticatorData: 'SZYN5YgOjGh0' },
  clientExtensionResults: { prf: { enabled: true } },
};
const asserted = {
  id: 'Y3JlZC0x',
  rawId: 'Y3JlZC0x',
  type: 'public-key',
  response: { authenticatorData: 'SZYN5YgOjGh0', clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0', signature: 'MEUCIQ', userHandle: 'dXNlci0x' },
  clientExtensionResults: {},
};

/** The module's static methods as a fake: `answer` is the canned result, or a library error object to throw. */
function fakeModule(opts: { supported?: boolean; create?: unknown; get?: unknown; throws?: unknown } = {}) {
  const calls: { method: 'create' | 'get' | 'isSupported'; arg?: unknown }[] = [];
  const answer = async (method: 'create' | 'get', arg: unknown, canned: unknown) => {
    calls.push({ method, arg });
    if (opts.throws !== undefined) throw opts.throws;
    return canned;
  };
  const module: NativePasskeyModule = {
    isSupported: () => {
      calls.push({ method: 'isSupported' });
      return opts.supported ?? true;
    },
    create: (r) => answer('create', r, opts.create ?? registered) as Promise<never>,
    get: (r) => answer('get', r, opts.get ?? asserted) as Promise<never>,
  };
  return { module, calls };
}
const libError = (error: string, message = 'native detail') => ({ error, message });

describe('the relying party is the build\'s own (T-1252, TST-AUTH-001)', () => {
  it('prod is zuzime.com; staging, preview and development (until T-1253) are staging.zuzime.com', () => {
    expect(expectedRpId('prod')).toBe(PROD);
    expect(expectedRpId('staging')).toBe(STAGING);
    expect(expectedRpId('preview')).toBe(STAGING);
    expect(expectedRpId('development')).toBe(STAGING);
    for (const env of APP_ENVS) expect([PROD, STAGING]).toContain(expectedRpId(env));
  });

  it('matches AUTH_RP_IDS in apps/api/src/config.ts and the staging associated domain in app.config.ts', () => {
    const api = /AUTH_RP_IDS\s*=\s*\{\s*staging:\s*'([^']+)',\s*prod:\s*'([^']+)'\s*\}/.exec(read('../../api/src/config.ts'));
    expect(api, 'AUTH_RP_IDS not found in apps/api/src/config.ts').not.toBeNull();
    expect(expectedRpId('staging')).toBe(api![1]);
    expect(expectedRpId('prod')).toBe(api![2]);
    expect(STAGING_WEBCREDENTIALS).toBe(`webcredentials:${expectedRpId('staging')}`);
    expect(JSON.parse(read('../app.json')).expo.ios.associatedDomains).toContain(`webcredentials:${expectedRpId('prod')}`);
  });
});

describe('options reach the native module unchanged, and only for this build\'s relying party (T-1252, TST-AUTH-002)', () => {
  it('create passes the server options through as given', async () => {
    const { module, calls } = fakeModule();
    await nativeAuthenticator(module, STAGING).create(creation);
    expect(calls.filter((c) => c.method === 'create')).toHaveLength(1);
    expect(calls.find((c) => c.method === 'create')!.arg).toBe(creation);
    expect(creation).toMatchObject({ challenge: 'Y2hhbGxlbmdl', user: { id: 'dXNlci0x' }, excludeCredentials: [{ id: 'b2xkLWNyZWQ' }], authenticatorSelection: { residentKey: 'required' } });
  });

  it('get passes the server options through as given', async () => {
    const { module, calls } = fakeModule();
    await nativeAuthenticator(module, STAGING).get(request);
    expect(calls.find((c) => c.method === 'get')!.arg).toBe(request);
  });

  it('create refuses another rp.id, a missing one and a malformed one with NoPasskey before calling the module', async () => {
    const { module, calls } = fakeModule();
    const auth = nativeAuthenticator(module, STAGING);
    const bad = [
      { ...creation, rp: { id: PROD, name: 'Zuz' } },
      { ...creation, rp: { id: 'evil.example', name: 'Zuz' } },
      { ...creation, rp: { id: `a.${STAGING}`, name: 'Zuz' } },
      { ...creation, rp: { id: 'STAGING.zuzime.com', name: 'Zuz' } },
      { ...creation, rp: { name: 'Zuz' } },
      { ...creation, rp: { id: 7 } },
      { ...creation, rp: undefined },
      { ...creation, rp: null },
      null,
      'staging.zuzime.com',
    ];
    for (const options of bad) await expect(auth.create(options), JSON.stringify(options)).rejects.toMatchObject({ code: 'NO_PASSKEY' });
    expect(calls).toEqual([]);
  });

  it('get refuses another rpId or a missing one with NoPasskey before calling the module', async () => {
    const { module, calls } = fakeModule();
    const auth = nativeAuthenticator(module, PROD);
    const bad = [request, { ...request, rpId: 'evil.example' }, { ...request, rpId: undefined }, { challenge: 'c' }, { ...request, rpId: '' }, { ...request, rpId: 1 }, null, undefined];
    for (const options of bad) await expect(auth.get(options), JSON.stringify(options)).rejects.toMatchObject({ code: 'NO_PASSKEY' });
    expect(calls).toEqual([]);
  });

  it('a prod build accepts zuzime.com and only that', async () => {
    const { module } = fakeModule();
    const auth = nativeAuthenticator(module, PROD);
    await expect(auth.get({ ...request, rpId: PROD })).resolves.toBeDefined();
    await expect(auth.create({ ...creation, rp: { id: PROD, name: 'Zuz' } })).resolves.toBeDefined();
    await expect(auth.create(creation)).rejects.toMatchObject({ code: 'NO_PASSKEY' });
  });
});

describe('the answer leaves as PublicKeyCredential.toJSON() would (T-1252, TST-AUTH-006)', () => {
  it('a registration keeps id, rawId, type, response fields, extension results and the attachment', async () => {
    const out = await nativeAuthenticator(fakeModule().module, STAGING).create(creation);
    expect(out).toEqual(registered);
  });

  it('an assertion has no attestationObject, and a missing rawId or type is filled from the id', async () => {
    const lib = { id: 'Y3JlZC0x', response: { authenticatorData: 'SZYN5YgOjGh0', clientDataJSON: 'eyJ0', signature: 'MEUCIQ', attestationObject: 'x' } };
    const out = await nativeAuthenticator(fakeModule({ get: lib }).module, STAGING).get(request);
    expect(out).toEqual({ id: 'Y3JlZC0x', rawId: 'Y3JlZC0x', type: 'public-key', response: { authenticatorData: 'SZYN5YgOjGh0', clientDataJSON: 'eyJ0', signature: 'MEUCIQ' }, clientExtensionResults: {} });
    expect(out).not.toHaveProperty('authenticatorAttachment');
  });

  it('standard base64 from the platform leaves as base64url, unpadded', async () => {
    const lib = { id: 'a+b/c==', rawId: 'a+b/c==', type: 'public-key', response: { authenticatorData: 'a+b/', clientDataJSON: 'c+d/e=', signature: 'f/g+' } };
    const out = (await nativeAuthenticator(fakeModule({ get: lib }).module, STAGING).get(request)) as typeof asserted;
    expect(out).toMatchObject({ id: 'a-b_c', rawId: 'a-b_c', response: { authenticatorData: 'a-b_', clientDataJSON: 'c-d_e', signature: 'f_g-' } });
  });

  it('a result the library could not have made (no id, no response) is not passed on', async () => {
    const auth = nativeAuthenticator(fakeModule({ get: { id: 'x' }, create: 'nope' }).module, STAGING);
    await expect(auth.get(request)).rejects.toThrow('Passkey result malformed');
    await expect(auth.create(creation)).rejects.toThrow('Passkey result malformed');
  });
});

describe('errors (T-1252, TST-AUTH-001)', () => {
  const run = (m: NativePasskeyModule, which: 'create' | 'get') => (which === 'create' ? nativeAuthenticator(m, STAGING).create(creation) : nativeAuthenticator(m, STAGING).get(request));

  it('the user dismissing the sheet is PasskeyCancelled on both ceremonies', async () => {
    for (const code of ['UserCancelled', 'NotAllowed', 'NotAllowedError', 'AbortError']) {
      for (const which of ['create', 'get'] as const) await expect(run(fakeModule({ throws: libError(code) }).module, which), `${which} ${code}`).rejects.toMatchObject({ code: 'PASSKEY_CANCELLED' });
    }
  });

  it('no support, no credential, no create option and a refused domain are NoPasskey', async () => {
    const refused = libError('RequestFailed', 'Application with identifier com.zuzime.app is not associated with domain staging.zuzime.com');
    for (const err of [libError('NotSupported'), libError('NoCredentials'), libError('NoCreateOption'), libError('NotConfigured'), libError('BadConfiguration', 'RP ID cannot be validated.'), refused]) {
      for (const which of ['create', 'get'] as const) await expect(run(fakeModule({ throws: err }).module, which), `${which} ${err.error}`).rejects.toMatchObject({ code: 'NO_PASSKEY' });
    }
  });

  it('isSupported() === false is NoPasskey and the ceremony is never started', async () => {
    const { module, calls } = fakeModule({ supported: false });
    await expect(run(module, 'get')).rejects.toMatchObject({ code: 'NO_PASSKEY' });
    await expect(run(module, 'create')).rejects.toMatchObject({ code: 'NO_PASSKEY' });
    expect(calls.filter((c) => c.method !== 'isSupported')).toEqual([]);
  });

  it('anything else rethrows without the options, the response or the native message', async () => {
    const secret = 'challenge=Y2hhbGxlbmdl user=noa@example.com';
    for (const which of ['create', 'get'] as const) {
      const err = await run(fakeModule({ throws: libError('TimedOut', secret) }).module, which).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain('TimedOut');
      expect(JSON.stringify([(err as Error).message, (err as Error).name, Object.keys(err as object)])).not.toMatch(/Y2hhbGxlbmdl|noa@example|native detail/);
      expect((err as Error).cause).toBeUndefined();
    }
    const odd = await run(fakeModule({ throws: new Error(secret) }).module, 'get').catch((e: unknown) => e);
    expect((odd as Error).message).not.toContain('Y2hhbGxlbmdl');
  });

  it('a cancel or no-passkey carries no native message either', async () => {
    const err = await run(fakeModule({ throws: libError('UserCancelled', 'user@example.com') }).module, 'get').catch((e: unknown) => e);
    expect(String((err as Error).message)).not.toContain('example.com');
  });
});
