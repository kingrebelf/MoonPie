/** Password strength for the owner account: an estimate in bits, a 0-4 score and one hint. No dictionary: honest about that. */
export interface Strength {
  score: 0 | 1 | 2 | 3 | 4;
  bits: number;
  label: 'too short' | 'weak' | 'fair' | 'good' | 'strong';
  hint: string;
}

const COMMON = ['password', 'moonpie', 'qwerty', 'letmein', 'admin', 'welcome', '123456', 'owner', 'changeme', 'iloveyou'];

export function passwordStrength(password: string, username = ''): Strength {
  if (password.length < 10) return { score: 0, bits: 0, label: 'too short', hint: 'Use 10 characters or more (the server refuses less).' };
  let alphabet = 0;
  if (/[a-z]/.test(password)) alphabet += 26;
  if (/[A-Z]/.test(password)) alphabet += 26;
  if (/[0-9]/.test(password)) alphabet += 10;
  if (/[^A-Za-z0-9]/.test(password)) alphabet += 33;
  const unique = new Set(password).size;
  // Repeats and runs carry little information: count distinct characters fully and the rest at a quarter.
  const effective = unique + (password.length - unique) / 4;
  let bits = effective * Math.log2(Math.max(alphabet, 2));
  const lower = password.toLowerCase();
  if (COMMON.some((word) => lower.includes(word))) bits -= 20;
  if (username && lower.includes(username.toLowerCase())) bits -= 15;
  if (/^(.)\1+$/.test(password) || /0123|1234|2345|3456|4567|5678|6789|abcd|qwer|asdf/.test(lower)) bits -= 15;
  bits = Math.max(0, Math.round(bits));
  if (bits < 40) return { score: 1, bits, label: 'weak', hint: 'Easy to guess. Add length: four unrelated words work well.' };
  if (bits < 60) return { score: 2, bits, label: 'fair', hint: 'Acceptable behind a login rate limit. Longer is better.' };
  if (bits < 80) return { score: 3, bits, label: 'good', hint: 'Good.' };
  return { score: 4, bits, label: 'strong', hint: 'Strong.' };
}

export function strengthMeter(strength: Strength): string {
  return `[${'#'.repeat(strength.score * 2)}${'.'.repeat(8 - strength.score * 2)}] ${strength.label}${strength.bits ? ` (about ${strength.bits} bits)` : ''}`;
}

/**
 * The "what next" lines for an install that left the owner to the browser. The server asks every caller of
 * `/api/setup/*` for the one-time token, this machine included, so the page always needs it. The token itself is
 * shown only to a person at a terminal: an unattended run's output usually lands in a log or a journal that other
 * local users can read, so there the file (0600, in the 0700 secrets directory) is named instead.
 */
export function setupHandOver(url: string, tokenFile: string, token: string | null, showToken: boolean): string[] {
  if (!token) return [`Web UI          ${url}`];
  return [
    `Web UI          ${url}/setup`,
    showToken
      ? `Setup token     ${token}   (one use; paste it on the setup page to create the owner, on this machine too)`
      : `Setup token     in ${tokenFile}   (one use; read it with: cat ${tokenFile}; the setup page asks for it, on this machine too)`,
  ];
}
