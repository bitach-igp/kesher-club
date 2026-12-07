// CompositeAuthPort (T-1213, REQ-AUTH-001/002/006): the auth port as two legs. The OTP leg answers `startOtp` and `verifyOtp`; the
// passkey leg answers the four passkey methods. Nothing crosses and the composite holds no state of its own, so every challenge, code
// and counter lives in the leg that issued it. Used while one leg is real and the other is still a simulator (a real OTP adapter is its own card).
import type { AuthPort } from './auth.ts';

/** The two OTP methods of `AuthPort`. */
export type OtpLeg = Pick<AuthPort, 'startOtp' | 'verifyOtp'>;

/** The four passkey methods of `AuthPort` (the WebAuthn adapter in `@zuz/adapters` has the same shape). */
export type PasskeyLeg = Pick<AuthPort, 'registrationOptions' | 'verifyRegistration' | 'authenticationOptions' | 'verifyAuthentication'>;

export class CompositeAuthPort implements AuthPort {
  private readonly otp: OtpLeg;
  private readonly passkey: PasskeyLeg;

  constructor(legs: { otp: OtpLeg; passkey: PasskeyLeg }) {
    this.otp = legs.otp;
    this.passkey = legs.passkey;
  }

  startOtp(phoneE164: string): ReturnType<AuthPort['startOtp']> {
    return this.otp.startOtp(phoneE164);
  }

  verifyOtp(otpId: string, code: string): ReturnType<AuthPort['verifyOtp']> {
    return this.otp.verifyOtp(otpId, code);
  }

  registrationOptions(user: { id: string; name: string }): ReturnType<AuthPort['registrationOptions']> {
    return this.passkey.registrationOptions(user);
  }

  verifyRegistration(...args: Parameters<AuthPort['verifyRegistration']>): ReturnType<AuthPort['verifyRegistration']> {
    return this.passkey.verifyRegistration(...args);
  }

  authenticationOptions(...args: Parameters<AuthPort['authenticationOptions']>): ReturnType<AuthPort['authenticationOptions']> {
    return this.passkey.authenticationOptions(...args);
  }

  verifyAuthentication(...args: Parameters<AuthPort['verifyAuthentication']>): ReturnType<AuthPort['verifyAuthentication']> {
    return this.passkey.verifyAuthentication(...args);
  }
}
