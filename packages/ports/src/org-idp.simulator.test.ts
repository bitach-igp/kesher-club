import { describe, expect, it } from 'vitest';
import { orgIdPContract } from './org-idp.contract.ts';
import { OrgIdPSimulator } from './org-idp.simulator.ts';

orgIdPContract('simulator', () => new OrgIdPSimulator(), {
  orgId: 'org_yeshiva_a',
  scimBearer: 'scim_org_yeshiva_a',
  codeFor: (subject, email) => `ok:${subject}:${email}`,
  sessionCodeFor: (subject, email) => `session:${subject}:${email}`,
  outageOrgId: 'org_outage',
});

describe('OrgIdPSimulator start recording (T-1141)', () => {
  it('records prompt and maxAge exactly as given, reflects them in the URL, and records nothing extra when they are absent', async () => {
    const sim = new OrgIdPSimulator();
    const redirectUri = 'https://console.kesher.example/sso/callback';
    const a = await sim.startSso('org_yeshiva_a', { state: 's-link', redirectUri, prompt: 'login', maxAge: 0 });
    const b = await sim.startSso('org_yeshiva_a', { state: 's-plain', redirectUri });
    expect(sim.starts).toEqual([
      { orgId: 'org_yeshiva_a', state: 's-link', prompt: 'login', maxAge: 0 },
      { orgId: 'org_yeshiva_a', state: 's-plain' },
    ]);
    const q = new URL(a.url).searchParams;
    expect(q.get('prompt')).toBe('login');
    expect(q.get('max_age')).toBe('0');
    expect(new URL(b.url).searchParams.has('prompt')).toBe(false);
    expect(new URL(b.url).searchParams.has('max_age')).toBe(false);
  });

  it('a failed start (unknown org, outage) records nothing', async () => {
    const sim = new OrgIdPSimulator();
    await expect(sim.startSso('org_outage', { state: 'x', redirectUri: 'https://c.example/cb', prompt: 'login' })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await expect(sim.startSso('org_nope', { state: 'y', redirectUri: 'https://c.example/cb' })).rejects.toMatchObject({ code: 'UNKNOWN_ORG' });
    expect(sim.starts).toEqual([]);
  });
});
