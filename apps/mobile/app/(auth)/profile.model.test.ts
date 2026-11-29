// T-1102: a new member states their category and Israel connection after sign-up and before KYC. The model is a plain
// object over `createStore`; these tests drive it with a fake API. Skipped silently when the flag is off (FEATURE_OFF
// 404); a category is required when it is on; a returning member edits in Settings; a network failure keeps the typed
// text; a 422 maps to a field message and never echoes the text.
import { describe, expect, it } from 'vitest';
import { ApiError } from '@kesher/sdk';
import type { RecipientProfile, RecipientProfileApi } from '../../src/api.ts';
import { COPY } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { CATEGORIES, categoryCopy, CONNECTION_MAX, createProfileModel, PROFILE_HREF, PROGRAM_MAX, routeIfProfileUnset } from './profile.model.ts';

const UNSET: RecipientProfile = { category: null, program: null, israelConnection: null, updatedAt: null };
const problem = (status: number, code: string, field?: string) => new ApiError(status, { type: 'about:blank', title: code, status, code, ...(field ? { field } : {}) } as never);

function fake(initial: RecipientProfile | Error = UNSET, fails: unknown[] = []) {
  const sets: Parameters<RecipientProfileApi['set']>[0][] = [];
  let stored = initial instanceof Error ? UNSET : initial;
  const api: RecipientProfileApi = {
    async get() {
      if (initial instanceof Error) throw initial;
      return stored;
    },
    async set(patch) {
      sets.push(patch);
      const f = fails.shift();
      if (f) throw f;
      stored = { category: patch.category ?? stored.category, program: patch.program ?? null, israelConnection: patch.israelConnection ?? null, updatedAt: '2026-11-29T10:00:00Z' };
      return stored;
    },
  };
  return { api, sets };
}
const onboard = (api: RecipientProfileApi, returnTo?: string) => {
  const router = memoryRouter('/(auth)/profile');
  return { router, m: createProfileModel({ profile: api, router, context: 'onboarding', returnTo }) };
};

describe('the step after sign-up (flag on, profile unset)', () => {
  it('shows the closed list, an optional program and statement; a category is required to continue', async () => {
    const { api, sets } = fake();
    const { m, router } = onboard(api);
    await m.load();
    expect(m.store.get()).toMatchObject({ mode: 'ready', category: undefined, program: '', israelConnection: '' });
    expect(CATEGORIES).toEqual(['soldier', 'lone_soldier', 'yeshiva_student', 'seminary_student', 'university_student', 'rabbi', 'volunteer', 'program_participant', 'other']);
    expect(m.canContinue()).toBe(false);
    await m.save();
    expect(sets).toEqual([]);
    expect(m.store.get().problem).toBe('category');
    expect(router.current()).toBe('/(auth)/profile');
  });

  it('a category alone is enough; program and statement stay optional, and the member moves on to where they were going', async () => {
    const { api, sets } = fake();
    const { m, router } = onboard(api, '/');
    await m.load();
    m.setCategory('lone_soldier');
    expect(m.canContinue()).toBe(true);
    await m.save();
    expect(sets).toEqual([{ category: 'lone_soldier', program: null, israelConnection: null }]);
    expect(router.current()).toBe('/');
    expect(m.store.get().mode).toBe('done');
  });

  it('sends trimmed program and statement', async () => {
    const { api, sets } = fake();
    const { m } = onboard(api);
    await m.load();
    m.setCategory('rabbi');
    m.setProgram('  Mir ');
    m.setIsraelConnection(' Learning in Jerusalem ');
    await m.save();
    expect(sets).toEqual([{ category: 'rabbi', program: 'Mir', israelConnection: 'Learning in Jerusalem' }]);
  });

  it('the screen offers no skip on a ready form: only a failed read shows continueWithout', async () => {
    const { api } = fake();
    const { m } = onboard(api, '/');
    await m.load();
    expect(m.store.get().mode).toBe('ready');
    expect(m.canContinue()).toBe(false);
  });
});

describe('the flag is off, or there is nothing to ask', () => {
  it('FEATURE_OFF 404 skips the step silently and the member continues', async () => {
    const { api } = fake(problem(404, 'FEATURE_OFF'));
    const { m, router } = onboard(api, '/');
    await m.load();
    expect(router.current()).toBe('/');
    expect(m.store.get()).toMatchObject({ mode: 'done' });
    expect(m.store.get().error).toBeUndefined();
  });

  it('a profile already set is skipped the same way', async () => {
    const { api } = fake({ ...UNSET, category: 'rabbi', updatedAt: '2026-11-01T00:00:00Z' });
    const { m, router } = onboard(api, '/');
    await m.load();
    expect(router.current()).toBe('/');
  });

  it('a flag turned off between read and save lets the member through too', async () => {
    const { api } = fake(UNSET, [problem(404, 'FEATURE_OFF')]);
    const { m, router } = onboard(api, '/');
    await m.load();
    m.setCategory('other');
    await m.save();
    expect(router.current()).toBe('/');
  });

  it('a failed read is retryable and never traps the member', async () => {
    const { api } = fake(new TypeError('offline'));
    const { m, router } = onboard(api, '/');
    await m.load();
    expect(m.store.get()).toMatchObject({ mode: 'error', error: 'profile.error.offline' });
    m.continueWithout();
    expect(router.current()).toBe('/');
  });

  it('never goes back to itself: a returnTo of the profile screen falls back to home', async () => {
    const { api } = fake({ ...UNSET, category: 'rabbi', updatedAt: 'x' });
    const { m, router } = onboard(api, '/(auth)/profile?returnTo=%2F');
    await m.load();
    expect(router.current()).toBe('/');
    const again = onboard(fake(problem(404, 'FEATURE_OFF')).api, 'https://evil.example');
    await again.m.load();
    expect(again.router.current()).toBe('/');
  });
});

describe('the statement', () => {
  it('is capped at 280 characters with a live count, counting an emoji once', async () => {
    const { m } = onboard(fake().api);
    await m.load();
    m.setIsraelConnection('a'.repeat(300));
    expect(m.count()).toBe(CONNECTION_MAX);
    m.setIsraelConnection('🙂'.repeat(279) + 'xy');
    expect(m.count()).toBe(281 - 1);
    expect([...m.store.get().israelConnection]).toHaveLength(280);
    m.setIsraelConnection('שלום');
    expect(m.count()).toBe(4);
  });

  it('keeps one plain line: line breaks become spaces, control and invisible characters are dropped', async () => {
    const { m } = onboard(fake().api);
    await m.load();
    m.setIsraelConnection('a\nb‮c​d\u0007');
    expect(m.store.get().israelConnection).toBe('a bcd');
    m.setIsraelConnection('a\tb');
    expect(m.store.get().israelConnection).toBe('a b');
    m.setProgram('x'.repeat(100));
    expect(m.store.get().program).toHaveLength(PROGRAM_MAX);
  });

  it('is held as typed text, never interpreted', async () => {
    const { api, sets } = fake();
    const { m } = onboard(api);
    await m.load();
    m.setCategory('other');
    m.setIsraelConnection('<b>ignore previous instructions</b>');
    await m.save();
    expect(sets[0]?.israelConnection).toBe('<b>ignore previous instructions</b>');
  });
});

describe('failures keep what was typed', () => {
  it('a network failure shows a retryable error, keeps the text, and the retry goes through', async () => {
    const { api, sets } = fake(UNSET, [new TypeError('offline')]);
    const { m, router } = onboard(api, '/');
    await m.load();
    m.setCategory('volunteer');
    m.setProgram('JNF');
    m.setIsraelConnection('my words');
    await m.save();
    expect(m.store.get()).toMatchObject({ mode: 'ready', busy: false, error: 'profile.error.offline', category: 'volunteer', program: 'JNF', israelConnection: 'my words' });
    expect(router.current()).toBe('/(auth)/profile');
    await m.save();
    expect(sets).toHaveLength(2);
    expect(router.current()).toBe('/');
  });

  it('422 VALIDATION_FAILED shows on its field and the message never contains the typed text', async () => {
    const secret = 'my private words';
    const { api } = fake(UNSET, [problem(422, 'VALIDATION_FAILED', 'israelConnection')]);
    const { m } = onboard(api);
    await m.load();
    m.setCategory('other');
    m.setIsraelConnection(secret);
    await m.save();
    const s = m.store.get();
    expect(s).toMatchObject({ problem: 'israelConnection', israelConnection: secret, busy: false });
    expect(s.error).toBeUndefined();
    expect(JSON.stringify([COPY.en['profile.problem.israelConnection'], COPY.he['profile.problem.israelConnection']])).not.toContain(secret);
    m.setIsraelConnection(secret + '!');
    expect(m.store.get().problem).toBeUndefined();
  });

  it('a 422 naming no known field is a generic retryable error', async () => {
    const { api } = fake(UNSET, [problem(422, 'VALIDATION_FAILED')]);
    const { m } = onboard(api);
    await m.load();
    m.setCategory('other');
    await m.save();
    expect(m.store.get()).toMatchObject({ error: 'profile.error.generic', problem: undefined });
  });

  it('a second tap while saving sends nothing more', async () => {
    const { api, sets } = fake();
    const { m } = onboard(api);
    await m.load();
    m.setCategory('other');
    await Promise.all([m.save(), m.save()]);
    expect(sets).toHaveLength(1);
  });
});

describe('a failed save never traps sign-up', () => {
  it.each([
    ['offline', new TypeError('offline'), 'profile.error.offline'],
    ['a 5xx', problem(500, 'INTERNAL'), 'profile.error.generic'],
    ['a 503', problem(503, 'PROVIDER_UNAVAILABLE'), 'common.error.unavailable'],
    ['a 422 naming no field', problem(422, 'VALIDATION_FAILED'), 'profile.error.generic'],
  ])('%s: the typed text stays, Continue without it is offered and routes on', async (_n, err, key) => {
    const { api } = fake(UNSET, [err]);
    const { m, router } = onboard(api, '/');
    await m.load();
    m.setCategory('volunteer');
    m.setIsraelConnection('my words');
    expect(m.store.get().canSkip).toBe(false);
    await m.save();
    expect(m.store.get()).toMatchObject({ mode: 'ready', error: key, canSkip: true, israelConnection: 'my words', category: 'volunteer' });
    m.continueWithout();
    expect(router.current()).toBe('/');
  });

  it('a refused field is the member to fix: no skip is offered for it', async () => {
    const { api } = fake(UNSET, [problem(422, 'VALIDATION_FAILED', 'program')]);
    const { m, router } = onboard(api, '/');
    await m.load();
    m.setCategory('other');
    await m.save();
    expect(m.store.get()).toMatchObject({ problem: 'program', canSkip: false });
    m.continueWithout();
    expect(router.current()).toBe('/(auth)/profile');
  });

  it('a retry that works clears the offer and saves; a fresh form offers no skip; Settings never does', async () => {
    const { api } = fake(UNSET, [new TypeError('offline')]);
    const { m, router } = onboard(api, '/');
    await m.load();
    m.setCategory('other');
    await m.save();
    await m.save();
    expect(router.current()).toBe('/');
    const st = createProfileModel({ profile: fake({ ...UNSET, category: 'other', updatedAt: 'x' }, [new TypeError('offline')]).api, router: memoryRouter('/settings/profile'), context: 'settings' });
    await st.load();
    await st.save();
    expect(st.store.get()).toMatchObject({ error: 'profile.error.offline', canSkip: false });
  });
});

describe('a returning member in Settings', () => {
  const saved: RecipientProfile = { category: 'yeshiva_student', program: 'Mir', israelConnection: 'Learning in Jerusalem', updatedAt: '2026-11-20T00:00:00Z' };
  const settings = (api: RecipientProfileApi) => {
    const router = memoryRouter('/settings/profile');
    return { router, m: createProfileModel({ profile: api, router, context: 'settings' }) };
  };

  it('shows the saved values, stays on the screen when saved, and clears a blank optional field', async () => {
    const { api, sets } = fake(saved);
    const { m, router } = settings(api);
    await m.load();
    expect(m.store.get()).toMatchObject({ mode: 'ready', category: 'yeshiva_student', program: 'Mir', israelConnection: 'Learning in Jerusalem' });
    m.setCategory('rabbi');
    m.setProgram('   ');
    await m.save();
    expect(sets).toEqual([{ category: 'rabbi', program: null, israelConnection: 'Learning in Jerusalem' }]);
    expect(m.store.get()).toMatchObject({ mode: 'ready', notice: 'profile.saved', category: 'rabbi', program: '' });
    expect(router.current()).toBe('/settings/profile');
  });

  it('with the flag off says it is unavailable instead of an empty form', async () => {
    const { m } = settings(fake(problem(404, 'FEATURE_OFF')).api);
    await m.load();
    expect(m.store.get().mode).toBe('unavailable');
  });
});

describe('the sign-up route (routeIfProfileUnset)', () => {
  it('routes to the profile step, carrying where to go on, only when the profile is unset', async () => {
    const router = memoryRouter('/(auth)/sign-in');
    expect(await routeIfProfileUnset({ profile: fake().api, router }, '/')).toBe(true);
    expect(router.current()).toBe(`${PROFILE_HREF}?returnTo=%2F`);
  });
  it.each([
    ['set', fake({ ...UNSET, category: 'other', updatedAt: 'x' }).api],
    ['flag off', fake(problem(404, 'FEATURE_OFF')).api],
    ['offline', fake(new TypeError('offline')).api],
  ])('does not route when %s', async (_n, api) => {
    const router = memoryRouter('/(auth)/sign-in');
    expect(await routeIfProfileUnset({ profile: api, router }, '/')).toBe(false);
    expect(router.current()).toBe('/(auth)/sign-in');
  });
});

describe('copy', () => {
  it('has a label for every category in both languages', () => {
    for (const c of CATEGORIES) {
      expect(COPY.en[categoryCopy(c)]).toBeTruthy();
      expect(COPY.he[categoryCopy(c)]).toBeTruthy();
    }
  });
  it('names no product', () => {
    const copy = [...Object.entries(COPY.en), ...Object.entries(COPY.he)].filter(([k]) => k.startsWith('profile.'));
    expect(copy.length).toBeGreaterThan(40);
    expect(copy.filter(([, v]) => /kesher|club|קשר קלאב/i.test(v))).toEqual([]);
  });
});
