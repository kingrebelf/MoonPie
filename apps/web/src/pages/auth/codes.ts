/**
 * What the one-time-code boxes accept. `digits`: an authenticator code. `email`: an emailed code (recovery, address
 * verification), 8 symbols of `EMAIL_CODE_ALPHABET` (no 0, 1, I or O); typed in any case, with or without the dash.
 */
import { EMAIL_CODE_ALPHABET } from '@moonpie/shared';

/** Keep only what a code of this kind can contain (`email`: capitals of the alphabet; dashes, spaces and look-alikes dropped). */
export function cleanCode(text: string, kind: 'digits' | 'email'): string {
  if (kind === 'digits') return text.replace(/\D/g, '');
  return [...text.toUpperCase()].filter((c) => EMAIL_CODE_ALPHABET.includes(c)).join('');
}
