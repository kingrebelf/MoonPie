/**
 * The pure part of account recovery (`/recover`): what the link carries, what to send, and what an answer means.
 * The server's rules: `POST /api/auth/recover` always answers 202 (it never says whether the account exists), and
 * `POST /api/auth/recover/complete` takes the email proof (the link's token, or the login and the 8-character code), the
 * new password and, for an account with two-factor sign-in, a current authenticator code or one backup code. When
 * that factor is missing or wrong it answers 401 with `param: "second_factor"`; its message says what to do when both
 * are lost (`moonpie-server reset-password` on the machine).
 */
import { ApiError, type RecoverComplete } from '../../api';

/** The token of a recovery link (`/recover?token=…`), or null. */
export function tokenFromSearch(search: string): string | null {
  const token = new URLSearchParams(search).get('token')?.trim() ?? '';
  return /^[A-Za-z0-9_-]{16,128}$/.test(token) ? token : null;
}

export type SecondFactor = { kind: 'totp' | 'backup'; value: string } | null;

export interface RecoverInput {
  token: string | null;
  login: string;
  code: string;
  password: string;
  factor: SecondFactor;
}

/** The body of `POST /api/auth/recover/complete`: the token when there is one, else the login and the code. */
export function recoverBody(input: RecoverInput): RecoverComplete {
  const body: RecoverComplete = input.token ? { token: input.token, new_password: input.password } : { login: input.login.trim(), code: input.code.trim(), new_password: input.password };
  if (input.factor?.kind === 'totp' && /^\d{6}$/.test(input.factor.value)) body.totp = input.factor.value;
  if (input.factor?.kind === 'backup' && input.factor.value.trim()) body.backup_code = input.factor.value.trim();
  return body;
}

export type RecoverProblem =
  /** Ask for (or re-ask for) the authenticator code or a backup code; the message is the server's. */
  | { kind: 'second_factor'; message: string }
  /** The email proof is not accepted: start over with a new code. */
  | { kind: 'code'; message: string }
  | { kind: 'rate'; message: string; retryAfter: number }
  | { kind: 'network'; message: string }
  | { kind: 'other'; message: string };

const upper = (text: string): string => text.replace(/^./, (c) => c.toUpperCase());

export function recoverProblem(e: unknown): RecoverProblem {
  if (!(e instanceof ApiError) || e.isNetwork) return { kind: 'network', message: 'The server did not answer. Check that Moon-Pie is running and that you can reach it.' };
  if (e.status === 401 && e.param === 'second_factor') return { kind: 'second_factor', message: upper(e.message) };
  if (e.status === 429) return { kind: 'rate', message: upper(e.message || 'Too many tries. Wait a little.'), retryAfter: e.retryAfter ?? 60 };
  if (e.status === 400 && /recovery code/i.test(e.message)) return { kind: 'code', message: upper(e.message) };
  return { kind: 'other', message: upper(e.message || 'That did not work. Try again.') };
}
