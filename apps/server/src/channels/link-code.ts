import { randomInt } from 'node:crypto';

/**
 * Chat link codes (SEC-29): 10 characters of the RFC 4648 base32 alphabet, 50 bits, shown as `ABCDE-FGHIJ`. Six
 * digits gave a guesser about 0.5 % per code at a 24-hour lifetime; 50 bits leave nothing to guess in the
 * per-account and per-connector failure caps. Typed case-insensitively, with or without the dash and spaces.
 */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const LINK_CODE_LENGTH = 10;
export const LINK_CODE_RE = /^[A-Z2-7]{10}$/;
/** A code never lives longer than an hour, whatever `channels.link_code_ttl_s` says. */
export const LINK_CODE_MAX_TTL_S = 3600;

export function newLinkCode(): string {
  let code = '';
  for (let i = 0; i < LINK_CODE_LENGTH; i += 1) code += ALPHABET[randomInt(0, ALPHABET.length)];
  return code;
}

/** What the person sees and types: `ABCDE-FGHIJ`. */
export function formatLinkCode(code: string): string {
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

/** What was typed after `/link`, in the form the code was stored in. */
export function normalizeLinkCode(text: string): string {
  return text.replace(/[\s-]+/g, '').toUpperCase();
}
