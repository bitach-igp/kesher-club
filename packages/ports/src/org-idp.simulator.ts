// OrgIdPPort simulator. Fixtures: org "org_outage" -> PROVIDER_UNAVAILABLE; SCIM bearer is
// `scim_<orgId>`; a callback code is `ok:<subject>:<email>[:group1,group2]` (the person authenticated just now) or
// `session:<subject>:<email>[:groups]` (the IdP already had a live session and did not ask again). A start that sent `prompt=login` or
// `max_age=0` makes the IdP ask again, so a `session:` code on that state is refused (INVALID_CODE), as a real IdP would never produce it (T-1141).
import { type Clock, fixedClock } from './base.ts';
import { OrgIdPError, type OrgIdentity, type OrgIdPPort, type OrgSsoStart, type OrgSsoStartInput, type ScimEvent } from './org-idp.ts';

interface DirectoryEntry {
  subject: string;
  email: string;
  active: boolean;
  rawState: 'active' | 'inactive';
}

/** What one successful `startSso` was asked for; `prompt` and `maxAge` are present only when the caller sent them. */
export interface OrgSsoStartRecord {
  orgId: string;
  state: string;
  prompt?: 'login';
  maxAge?: number;
}

export class OrgIdPSimulator implements OrgIdPPort {
  /** Every successful start, oldest first, for tests that assert what a caller asked the IdP for. */
  readonly starts: OrgSsoStartRecord[] = [];
  private readonly states = new Map<string, string>();
  private readonly reauth = new Set<string>();
  private readonly directory = new Map<string, Map<string, DirectoryEntry>>();
  private readonly seenEvents = new Map<string, ScimEvent>();

  readonly clock: Clock;
  constructor(clock: Clock = fixedClock(), orgs: readonly string[] = ['org_yeshiva_a', 'org_sem_b']) {
    this.clock = clock;
    for (const o of orgs) this.directory.set(o, new Map());
  }

  async startSso(orgId: string, input: OrgSsoStartInput): Promise<OrgSsoStart> {
    if (orgId === 'org_outage') throw new OrgIdPError('PROVIDER_UNAVAILABLE', 'Simulated IdP outage');
    if (!this.directory.has(orgId)) throw new OrgIdPError('UNKNOWN_ORG', `No SSO connection for ${orgId}`);
    this.states.set(input.state, orgId);
    this.starts.push({ orgId, state: input.state, ...(input.prompt ? { prompt: input.prompt } : {}), ...(input.maxAge !== undefined ? { maxAge: input.maxAge } : {}) });
    if (input.prompt === 'login' || input.maxAge === 0) this.reauth.add(input.state);
    const q = new URLSearchParams({ state: input.state, redirect_uri: input.redirectUri });
    if (input.prompt) q.set('prompt', input.prompt);
    if (input.maxAge !== undefined) q.set('max_age', String(input.maxAge));
    return { url: `https://sso.sim.kesher.example/${orgId}/authorize?${q}`, state: input.state };
  }

  async handleCallback(input: { code: string; state: string }): Promise<OrgIdentity> {
    const orgId = this.states.get(input.state);
    if (!orgId) throw new OrgIdPError('STATE_MISMATCH', 'Unknown state');
    this.states.delete(input.state);
    const forced = this.reauth.delete(input.state);
    const m = /^(ok|session):([\w-]+):([^:]+)(?::([\w,-]+))?$/.exec(input.code);
    if (!m) throw new OrgIdPError('INVALID_CODE', 'Code not recognised');
    if (forced && m[1] === 'session') throw new OrgIdPError('INVALID_CODE', 'The IdP was asked to authenticate again');
    const [, , subject, email, groups] = m;
    const dir = this.directory.get(orgId)!;
    if (!dir.has(subject!)) dir.set(subject!, { subject: subject!, email: email!, active: true, rawState: 'active' });
    else if (!dir.get(subject!)!.active) throw new OrgIdPError('INVALID_CODE', 'User deactivated');
    return { orgId, subject: subject!, email: email!, displayName: email!.split('@')[0]!, groups: groups ? groups.split(',') : [] };
  }

  async parseScimEvent(orgId: string, bearer: string, body: unknown): Promise<ScimEvent> {
    if (bearer !== `scim_${orgId}`) throw new OrgIdPError('SCIM_UNAUTHORIZED', 'Bad SCIM bearer');
    const b = body as Partial<ScimEvent> & { eventId?: string };
    if (!b || typeof b.eventId !== 'string' || typeof b.subject !== 'string' || (typeof b.email !== 'string' && b.op !== 'deactivate') || !['create', 'update', 'deactivate'].includes(b.op ?? '')) {
      throw new OrgIdPError('SCIM_MALFORMED', 'SCIM event missing fields');
    }
    const prior = this.seenEvents.get(`${orgId}:${b.eventId}`);
    if (prior) return prior;
    const event: ScimEvent = {
      orgId,
      op: b.op!,
      subject: b.subject,
      email: b.email ?? '',
      active: b.op !== 'deactivate',
      occurredAt: b.occurredAt ?? this.clock.now().toISOString(),
      eventId: b.eventId,
    };
    const dir = this.directory.get(orgId);
    if (!dir) throw new OrgIdPError('UNKNOWN_ORG', orgId);
    dir.set(event.subject, { subject: event.subject, email: event.email || dir.get(event.subject)?.email || '', active: event.active, rawState: event.active ? 'active' : 'inactive' });
    this.seenEvents.set(`${orgId}:${b.eventId}`, event);
    return event;
  }

  async listDirectory(orgId: string): Promise<readonly DirectoryEntry[]> {
    const dir = this.directory.get(orgId);
    if (!dir) throw new OrgIdPError('UNKNOWN_ORG', orgId);
    return [...dir.values()].map((e) => ({ ...e }));
  }
}
