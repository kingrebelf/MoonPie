export interface FakeSmtpOptions {
  port?: number;
  host?: string;
  /** `starttls` (default): plain, upgraded on STARTTLS. `tls`: TLS from the start. `none`: never encrypted. */
  tls?: 'starttls' | 'tls' | 'none';
  /** Credentials AUTH accepts; null = no AUTH offered (and none required). */
  auth?: { username: string; password: string } | null;
  authMethods?: ('PLAIN' | 'LOGIN')[];
  /** Offer AUTH before STARTTLS (a misconfigured server). */
  authBeforeTls?: boolean;
  /** With `auth`: MAIL FROM needs a successful AUTH first (default true). */
  requireAuth?: boolean;
  rejectRecipient?: (address: string) => boolean;
  rejectData?: boolean;
  /** Accept connections but never greet. */
  silent?: boolean;
  cert?: { key: string; cert: string };
}

export interface FakeSmtpMessage {
  from: string | null;
  to: string[];
  /** The message as received (headers and body, dot-unstuffed, CRLF line ends). */
  data: string;
  /** The user name that authenticated, or null. */
  auth: string | null;
  tls: boolean;
  time: number;
}

export interface FakeSmtp {
  port: number;
  host: string;
  /** PEM of the self-signed certificate (null without TLS). */
  cert: string | null;
  messages: FakeSmtpMessage[];
  sessions: { opened: number; tls: number; authFailures: number };
  waitForMessage(match?: (message: FakeSmtpMessage) => boolean, timeoutMs?: number): Promise<FakeSmtpMessage>;
  close(): Promise<void>;
}

export function startFakeSmtp(options?: FakeSmtpOptions): Promise<FakeSmtp>;
export function selfSignedCert(): { key: string; cert: string };
export function decodeMessage(data: string): { headers: Record<string, string>; subject: string; text: string; html: string };
export function codeOf(message: FakeSmtpMessage): string | null;
export function tokenOf(message: FakeSmtpMessage): string | null;
