/**
 * Passkeys (WebAuthn, SEC-F04): a second factor after the password, or (`settings.auth.passkeys: passwordless`) a
 * sign-in of their own for the roles `passkey_passwordless_roles` names. The ceremonies are @simplewebauthn/server's;
 * this file keeps the credentials (public keys only: a passkey's private key never leaves the authenticator), the
 * one-time challenges and the binding of both to the host name the browser was on.
 *
 * Binding. The browser puts the page's origin in what the authenticator signs, and the authenticator answers only
 * for the relying-party id (a host name) the credential was made for. The server checks both against the request:
 * the origin must be the scheme and `Host` the request came with, the rp id `settings.auth.passkey_rp_id` or that
 * host name, and a stored credential is used only for the rp id it was registered under. A phishing page on another
 * name gets nothing its authenticator would sign for this one.
 */
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type AuthenticatorTransportFuture, type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { Passkey, Settings, User } from '@moonpie/shared';
import type { Database } from '../db/database.js';
import { ApiError } from '../http/errors.js';
import { randomToken } from '../util/crypto.js';
import { nowS } from '../util/misc.js';

interface PasskeyRow {
  id: string;
  user_id: string;
  name: string;
  public_key: Uint8Array;
  counter: number;
  transports: string;
  device_type: string | null;
  backed_up: number;
  rp_id: string;
  created_at: number;
  last_used_at: number | null;
  [key: string]: unknown;
}

/** Where a ceremony happens: the origin the browser must report and the relying-party id the credential is bound to. */
export interface PasskeyScope {
  origin: string;
  rpId: string;
}

interface Challenge {
  challenge: string;
  kind: 'register' | 'login';
  /** The user a registration is for, or a second-factor sign-in must end as; null for a passwordless sign-in. */
  userId: string | null;
  scope: PasskeyScope;
  expiresAt: number;
}

const CHALLENGE_TTL_S = 300;
const MAX_CHALLENGES = 2000;
export const MAX_PASSKEYS_PER_USER = 20;

const HOST_HEADER = /^([A-Za-z0-9.-]+)(:\d{1,5})?$/;

/**
 * The origin and rp id of a request, or a 400 when its `Host` cannot be one (an IP literal in brackets, junk). WebAuthn
 * also needs a secure context: https, or plain http on `localhost`, which the browser enforces itself.
 */
export function passkeyScopeOf(settings: Settings, host: string | undefined, https: boolean): PasskeyScope {
  const match = typeof host === 'string' ? HOST_HEADER.exec(host.trim()) : null;
  if (!match?.[1]) throw new ApiError(400, 'invalid_request', 'passkeys need the page to be opened under a host name');
  const hostname = match[1].toLowerCase().replace(/\.+$/, '');
  const rpId = settings.auth.passkey_rp_id ?? hostname;
  if (hostname !== rpId && !hostname.endsWith(`.${rpId}`)) {
    throw new ApiError(400, 'invalid_request', `passkeys are set up for ${rpId} (settings.auth.passkey_rp_id); open the app under that name`);
  }
  return { origin: `${https ? 'https' : 'http'}://${host!.trim().toLowerCase()}`, rpId };
}

function toPasskey(row: PasskeyRow): Passkey {
  return {
    id: row.id,
    name: row.name,
    rp_id: row.rp_id,
    device_type: row.device_type === 'multiDevice' ? 'multi_device' : row.device_type === 'singleDevice' ? 'single_device' : null,
    backed_up: row.backed_up === 1,
    created_at: row.created_at,
    last_used_at: row.last_used_at,
  };
}

function parseTransports(text: string): AuthenticatorTransportFuture[] {
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? (value.filter((item) => typeof item === 'string') as AuthenticatorTransportFuture[]) : [];
  } catch {
    return [];
  }
}

export class PasskeyService {
  private readonly challenges = new Map<string, Challenge>();

  constructor(
    private readonly db: Database,
    private readonly settings: () => Settings,
  ) {}

  mode(): Settings['auth']['passkeys'] {
    return this.settings().auth.passkeys;
  }

  enabled(): boolean {
    return this.mode() !== 'off';
  }

  private requireEnabled(): void {
    if (!this.enabled()) throw new ApiError(403, 'forbidden', 'passkeys are turned off on this server (settings.auth.passkeys)');
  }

  list(userId: string): Passkey[] {
    return this.db.all<PasskeyRow>('SELECT * FROM passkeys WHERE user_id = ? ORDER BY created_at', userId).map(toPasskey);
  }

  /** Does the user have a passkey the sign-in asks for after the password (passkeys on, one registered for this rp id)? */
  enrolled(userId: string, rpId: string | null): boolean {
    if (!this.enabled()) return false;
    const row = rpId === null
      ? this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?', userId)
      : this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ? AND rp_id = ?', userId, rpId);
    return (row?.n ?? 0) > 0;
  }

  remove(userId: string, id: string): Passkey {
    const row = this.db.get<PasskeyRow>('SELECT * FROM passkeys WHERE id = ? AND user_id = ?', id, userId);
    if (!row) throw new ApiError(404, 'not_found', 'no such passkey');
    this.db.run('DELETE FROM passkeys WHERE id = ? AND user_id = ?', id, userId);
    return toPasskey(row);
  }

  private remember(challenge: Omit<Challenge, 'expiresAt'>): string {
    const now = nowS();
    for (const [id, entry] of this.challenges) if (entry.expiresAt <= now) this.challenges.delete(id);
    while (this.challenges.size >= MAX_CHALLENGES) this.challenges.delete(this.challenges.keys().next().value as string);
    const id = randomToken(18);
    this.challenges.set(id, { ...challenge, expiresAt: now + CHALLENGE_TTL_S });
    return id;
  }

  /** A challenge is used once, whatever the outcome. */
  private take(id: string, kind: Challenge['kind']): Challenge {
    const entry = this.challenges.get(id);
    this.challenges.delete(id);
    if (!entry || entry.kind !== kind || entry.expiresAt <= nowS()) {
      throw new ApiError(400, 'invalid_request', 'that passkey request has expired or was used; start again', { param: 'challenge_id' });
    }
    return entry;
  }

  async registrationOptions(user: User, scope: PasskeyScope, serverName: string): Promise<{ challenge_id: string; options: PublicKeyCredentialCreationOptionsJSON }> {
    this.requireEnabled();
    const existing = this.db.all<PasskeyRow>('SELECT * FROM passkeys WHERE user_id = ?', user.id);
    if (existing.length >= MAX_PASSKEYS_PER_USER) throw new ApiError(409, 'conflict', `an account can have at most ${MAX_PASSKEYS_PER_USER} passkeys; remove one first`);
    const options = await generateRegistrationOptions({
      rpName: serverName.slice(0, 64),
      rpID: scope.rpId,
      userName: user.username,
      userID: new TextEncoder().encode(user.id),
      attestationType: 'none',
      excludeCredentials: existing.filter((row) => row.rp_id === scope.rpId).map((row) => ({ id: row.id, transports: parseTransports(row.transports) })),
      // Discoverable, so the same passkey can sign in without a user name when that is allowed.
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
    });
    return { challenge_id: this.remember({ challenge: options.challenge, kind: 'register', userId: user.id, scope }), options };
  }

  async register(user: User, scope: PasskeyScope, challengeId: string, name: string, response: RegistrationResponseJSON): Promise<Passkey> {
    this.requireEnabled();
    const challenge = this.take(challengeId, 'register');
    if (challenge.userId !== user.id || challenge.scope.origin !== scope.origin || challenge.scope.rpId !== scope.rpId) {
      throw new ApiError(400, 'invalid_request', 'that passkey request belongs to another session or address; start again', { param: 'challenge_id' });
    }
    let verified;
    try {
      verified = await verifyRegistrationResponse({ response, expectedChallenge: challenge.challenge, expectedOrigin: scope.origin, expectedRPID: scope.rpId, requireUserVerification: false });
    } catch (error) {
      throw new ApiError(400, 'invalid_request', `the passkey could not be checked: ${error instanceof Error ? error.message : 'invalid response'}`);
    }
    if (!verified.verified) throw new ApiError(400, 'invalid_request', 'the passkey could not be verified');
    const info = verified.registrationInfo;
    if (this.db.get('SELECT 1 FROM passkeys WHERE id = ?', info.credential.id)) throw new ApiError(409, 'conflict', 'this passkey is registered already');
    this.db.run(
      'INSERT INTO passkeys (id, user_id, name, public_key, counter, transports, device_type, backed_up, rp_id, created_at, last_used_at) VALUES (?,?,?,?,?,?,?,?,?,?,NULL)',
      info.credential.id,
      user.id,
      name,
      Buffer.from(info.credential.publicKey),
      info.credential.counter,
      JSON.stringify(info.credential.transports ?? response.response.transports ?? []),
      info.credentialDeviceType,
      info.credentialBackedUp ? 1 : 0,
      scope.rpId,
      nowS(),
    );
    return toPasskey(this.db.get<PasskeyRow>('SELECT * FROM passkeys WHERE id = ?', info.credential.id)!);
  }

  /**
   * Options for a sign-in. With a user (second factor, after the password was right): their passkeys for this rp id.
   * Without (passwordless): no list, the authenticator offers the passkeys it holds for this rp id.
   */
  async loginOptions(userId: string | null, scope: PasskeyScope): Promise<{ challenge_id: string; options: PublicKeyCredentialRequestOptionsJSON }> {
    this.requireEnabled();
    const allow = userId === null ? undefined : this.db.all<PasskeyRow>('SELECT * FROM passkeys WHERE user_id = ? AND rp_id = ?', userId, scope.rpId).map((row) => ({ id: row.id, transports: parseTransports(row.transports) }));
    const options = await generateAuthenticationOptions({
      rpID: scope.rpId,
      allowCredentials: allow,
      // Alone, the passkey is the whole sign-in: the authenticator must check its PIN or biometrics too.
      userVerification: userId === null ? 'required' : 'preferred',
    });
    return { challenge_id: this.remember({ challenge: options.challenge, kind: 'login', userId, scope }), options };
  }

  /**
   * Check a sign-in assertion. `userId`: the account the password named (second factor), or null (passwordless: the
   * credential names the account). Returns the user id the passkey belongs to, or null when it does not verify.
   */
  async verifyLogin(userId: string | null, scope: PasskeyScope, challengeId: string, response: AuthenticationResponseJSON): Promise<string | null> {
    this.requireEnabled();
    const challenge = this.take(challengeId, 'login');
    if (challenge.userId !== userId || challenge.scope.origin !== scope.origin || challenge.scope.rpId !== scope.rpId) return null;
    const row = this.db.get<PasskeyRow>('SELECT * FROM passkeys WHERE id = ?', response.id);
    if (!row || row.rp_id !== scope.rpId || (userId !== null && row.user_id !== userId)) return null;
    let result;
    try {
      result = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge.challenge,
        expectedOrigin: scope.origin,
        expectedRPID: scope.rpId,
        credential: { id: row.id, publicKey: new Uint8Array(row.public_key), counter: row.counter, transports: parseTransports(row.transports) },
        requireUserVerification: userId === null,
      });
    } catch {
      return null;
    }
    if (!result.verified) return null;
    // A counter that goes backwards means a cloned authenticator: the library refuses it; record the new one.
    this.db.run('UPDATE passkeys SET counter = ?, last_used_at = ?, backed_up = ? WHERE id = ?', result.authenticationInfo.newCounter, nowS(), result.authenticationInfo.credentialBackedUp ? 1 : 0, row.id);
    return row.user_id;
  }
}
