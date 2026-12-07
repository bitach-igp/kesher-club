// Passkey registration (T-0110, REQ-AUTH-001) and authentication with device binding (T-0111,
// REQ-AUTH-002). Two-step ceremonies: a call without `response` returns options; the second call
// verifies. Passkeys are the only sign-in; the response carries the recovery entry point as a link.
import { randomUUID } from 'node:crypto';
import { DomainError, uuidv7 } from '@zuz/domain';
import { passkeyCredentialId, type AuthPort, type Clock, type PasskeyAuthenticationOptions, type PasskeyAuthenticationResponse, type PasskeyRegistrationOptions, type PasskeyRegistrationResponse } from '@zuz/ports';
import { sha256Url } from '../crypto/hash.ts';
import { MemoryAuthEvents, type AuthEventSink } from './auth-events.ts';
import type { Principal } from '../http.ts';
import type { OtpService } from './otp.ts';
import type { IdentityRepository, StoredPasskey } from './repository.ts';
import type { TokenPair, TokenService } from './tokens.ts';

const CEREMONY_TTL_MS = 60_000;

export interface RegisterInput {
  deviceId: string;
  deviceName: string;
  /** New account: the otp-session from verifyOtp(purpose=register or recovery). */
  otpSessionToken?: string;
  /** Existing account adding a device. */
  principal?: Principal;
  response?: PasskeyRegistrationResponse;
  /** Set by RecoveryService: the ceremony re-keys an existing account. */
  recoveryFor?: string;
  /** A referral code the new member carried (T-1110): untrusted, optional, only read for a brand-new account. */
  referralCode?: unknown;
}

/** What sign-up needs of the referral feature: record the code once, never throw, never tell the caller anything. */
export interface ReferralAttributor {
  attribute(partyId: string, code: unknown, now: Date): Promise<void>;
}

export interface RegisterResult {
  options?: PasskeyRegistrationOptions;
  credentialId?: string;
  tokens?: TokenPair;
}

export interface AuthenticateInput {
  deviceId: string;
  response?: PasskeyAuthenticationResponse;
}

export interface AuthenticateResult {
  options?: PasskeyAuthenticationOptions;
  tokens?: TokenPair;
  /** The only non-passkey path offered (REQ-AUTH-002). */
  recovery: { label: string; path: string };
}

export type { AuthEvent } from './auth-events.ts';

export class PasskeyService {
  /** Where `new_device_sign_in` and `passkey_added` go (T-1127): the durable ops.auth_event outbox in the app, a memory sink in unit tests. */
  readonly events: AuthEventSink;

  private readonly port: AuthPort;
  private readonly repo: IdentityRepository;
  private readonly tokens: TokenService;
  private readonly clock: Clock;
  private readonly otp: OtpService | undefined;
  private readonly referral: ReferralAttributor | undefined;
  constructor(
    port: AuthPort,
    repo: IdentityRepository,
    tokens: TokenService,
    clock: Clock,
    otp?: OtpService,
    referral?: ReferralAttributor,
    events: AuthEventSink = new MemoryAuthEvents(),
  ) {
    this.events = events;
    this.port = port;
    this.repo = repo;
    this.tokens = tokens;
    this.clock = clock;
    this.otp = otp;
    this.referral = referral;
  }

  private staleBefore(now: Date): string {
    return new Date(now.getTime() - CEREMONY_TTL_MS).toISOString();
  }

  async register(input: RegisterInput): Promise<RegisterResult> {
    const now = this.clock.now();
    // The key may embed the otp-session token, so only its hash reaches the table.
    const ceremonyKey = sha256Url(`${input.deviceId}|${input.otpSessionToken ?? input.principal?.partyId ?? input.recoveryFor ?? ''}`);
    if (!input.response) {
      const partyId = input.recoveryFor ?? input.principal?.partyId ?? `pending:${randomUUID()}`;
      const options = await this.port.registrationOptions({ id: partyId, name: input.principal ? partyId : 'new member' });
      await this.repo.saveCeremony({ ceremonyId: uuidv7(), kind: 'registration', key: ceremonyKey, partyId, options, issuedAt: now.toISOString() }, this.staleBefore(now));
      return { options };
    }
    const pending = await this.repo.takeCeremony('registration', ceremonyKey, now.toISOString());
    if (!pending || now.getTime() - Date.parse(pending.issuedAt) > CEREMONY_TTL_MS) throw new DomainError('UNAUTHENTICATED', 'Registration ceremony missing or expired');

    let cred;
    try {
      cred = await this.port.verifyRegistration(pending.options as PasskeyRegistrationOptions, input.response);
    } catch {
      throw new DomainError('UNAUTHENTICATED', 'Passkey registration could not be verified');
    }

    let partyId = pending.partyId;
    let roles: readonly string[] = ['member'];
    if (input.recoveryFor) {
      partyId = input.recoveryFor;
      roles = (await this.repo.findUser(partyId))?.roles ?? roles;
    } else if (input.principal) {
      roles = input.principal.roles;
    } else {
      if (!input.otpSessionToken || !this.otp) throw new DomainError('UNAUTHENTICATED', 'Phone verification required');
      const { phone } = await this.otp.consumeSession(input.otpSessionToken, 'register');
      if (await this.repo.findUserByPhone(phone)) throw new DomainError('IDEMPOTENCY_CONFLICT', 'An account with this phone already exists; sign in or recover');
      partyId = randomUUID();
      await this.repo.createUser({ partyId, phone, status: 'active', roles, createdAt: now.toISOString() });
      if (input.referralCode !== undefined) await this.referral?.attribute(partyId, input.referralCode, now);
    }

    const stored: StoredPasskey = { credentialId: cred.credentialId, partyId, publicKey: cred.publicKey, counter: cred.counter, deviceId: input.deviceId, deviceName: input.deviceName, createdAt: now.toISOString() };
    // The event before the writes (T-1127), keyed on the credential id: a failure after it can only repeat the insert, which the key makes a
    // no-op. Emitting after the passkey row would lose the alert when the emit fails (the ceremony is spent, nothing retries it), and a single
    // transaction needs the identity store; the residual cost is an alert for a verified passkey whose row then failed to write.
    if (input.principal) await this.events.emit({ type: 'passkey_added', partyId, deviceId: input.deviceId, at: now.toISOString(), credentialId: cred.credentialId });
    await this.repo.addPasskey(stored);
    await this.repo.upsertDevice({ partyId, deviceId: input.deviceId, firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString() });
    const tokens = input.principal ? undefined : await this.tokens.issue({ partyId, deviceId: input.deviceId, roles });
    return { credentialId: cred.credentialId, ...(tokens ? { tokens } : {}) };
  }

  async authenticate(input: AuthenticateInput): Promise<AuthenticateResult> {
    const now = this.clock.now();
    const recovery = { label: "Can't use passkey?", path: '/auth/otp' };
    if (!input.response) {
      // Discoverable credentials: no allow-list, the authenticator picks the resident key.
      const options = await this.port.authenticationOptions([]);
      await this.repo.saveCeremony({ ceremonyId: uuidv7(), kind: 'authentication', key: input.deviceId, partyId: '', options, issuedAt: now.toISOString() }, this.staleBefore(now));
      return { options, recovery };
    }
    const pending = await this.repo.takeCeremony('authentication', input.deviceId, now.toISOString());
    if (!pending || now.getTime() - Date.parse(pending.issuedAt) > CEREMONY_TTL_MS) throw new DomainError('UNAUTHENTICATED', 'Sign-in ceremony missing or expired');

    // The body is untrusted: the id comes from either wire form, and anything else is an unknown passkey.
    const credentialId = passkeyCredentialId(input.response);
    const stored = credentialId === undefined ? undefined : await this.repo.findPasskey(credentialId);
    if (!stored) throw new DomainError('UNAUTHENTICATED', 'Unknown passkey');
    const user = await this.repo.findUser(stored.partyId);
    if (!user || user.status === 'closed') throw new DomainError('UNAUTHENTICATED', 'Account unavailable');
    let result;
    try {
      result = await this.port.verifyAuthentication(pending.options as PasskeyAuthenticationOptions, input.response, { credentialId: stored.credentialId, publicKey: stored.publicKey, counter: stored.counter, userId: stored.partyId, createdAt: stored.createdAt });
    } catch {
      throw new DomainError('UNAUTHENTICATED', 'Passkey assertion rejected');
    }
    if (!result.verified) throw new DomainError('UNAUTHENTICATED', 'Passkey assertion rejected');
    if (!(await this.repo.updatePasskeyCounter(stored.credentialId, result.newCounter, now.toISOString()))) throw new DomainError('UNAUTHENTICATED', 'Passkey assertion rejected');

    await recordSignIn(this.repo, this.events, user.partyId, input.deviceId, now.toISOString());
    const tokens = await this.tokens.issue({ partyId: user.partyId, deviceId: input.deviceId, roles: user.roles });
    return { tokens, recovery };
  }
}

/**
 * The device step of every sign-in method (T-1127): an unknown device emits `new_device_sign_in` to the durable sink FIRST, then the
 * device row is written. A failure between the two leaves the device unknown, so the retry emits again (one row, by key) and the alert
 * survives; a session is issued only after both, so no session exists without its event. A device known before the outbox existed
 * emits nothing.
 */
export async function recordSignIn(identity: Pick<IdentityRepository, 'listDevices' | 'upsertDevice'>, events: AuthEventSink, partyId: string, deviceId: string, at: string): Promise<void> {
  const known = (await identity.listDevices(partyId)).some((d) => d.deviceId === deviceId);
  if (!known) await events.emit({ type: 'new_device_sign_in', partyId, deviceId, at });
  await identity.upsertDevice({ partyId, deviceId, firstSeenAt: at, lastSeenAt: at });
}
