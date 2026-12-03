import { useEffect, useRef, type ClipboardEvent, type KeyboardEvent, type ReactNode } from 'react';
import clsx from 'clsx';
import { AnimatePresence, motion } from 'motion/react';
import { Eye, EyeOff, Moon, Sun } from 'lucide-react';
import { EMAIL_CODE_LENGTH } from '@moonpie/shared';
import { IconButton, Tooltip, useTheme } from '@moonpie/ui';
import { cleanCode } from './codes';

/** Theme switch that sits in a corner of the full-screen auth pages. */
export function ThemeCorner() {
  const { theme, toggle } = useTheme();
  return (
    <div className="auth-theme">
      <Tooltip content={theme === 'dark' ? 'Switch to the light theme' : 'Switch to the dark theme'} side="bottom">
        <IconButton label="Switch theme" variant="ghost" onClick={toggle}>
          <AnimatePresence mode="wait" initial={false}>
            <motion.span key={theme} className="auth-theme__ico" initial={{ rotate: -70, opacity: 0, scale: 0.6 }} animate={{ rotate: 0, opacity: 1, scale: 1 }} exit={{ rotate: 70, opacity: 0, scale: 0.6 }} transition={{ duration: 0.18 }}>
              {theme === 'dark' ? <Moon size={18} /> : <Sun size={18} />}
            </motion.span>
          </AnimatePresence>
        </IconButton>
      </Tooltip>
    </div>
  );
}

/** The eye button inside a password field. */
export function RevealButton({ shown, onToggle }: { shown: boolean; onToggle: () => void }) {
  return (
    <button type="button" className="auth-reveal" onClick={onToggle} aria-label={shown ? 'Hide password' : 'Show password'} aria-pressed={shown}>
      <AnimatePresence mode="wait" initial={false}>
        <motion.span key={shown ? 'on' : 'off'} className="auth-theme__ico" initial={{ opacity: 0, scale: 0.7 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.7 }} transition={{ duration: 0.12 }}>
          {shown ? <EyeOff size={17} /> : <Eye size={17} />}
        </motion.span>
      </AnimatePresence>
    </button>
  );
}

/** Tracks Caps Lock from key events on the wrapped field. */
export function capsFromEvent(e: KeyboardEvent<HTMLElement>): boolean {
  return typeof e.getModifierState === 'function' && e.getModifierState('CapsLock');
}

export interface OtpInputProps {
  value: string;
  onChange: (code: string) => void;
  /** Called once every box is filled. */
  onComplete: (code: string) => void;
  disabled?: boolean;
  invalid?: boolean;
  length?: number;
  /**
   * `digits` (default): six digits, an authenticator code. `email`: an emailed code, 8 letters and digits of
   * `EMAIL_CODE_ALPHABET` shown as two groups of four; typed in any case, dashes and spaces dropped.
   */
  kind?: 'digits' | 'email';
  autoFocus?: boolean;
  /** `data-testid` of the first box: filling it with the whole code enters every digit. */
  testId?: string;
}

/** One box per symbol of a one-time code: typing advances, Backspace goes back, a pasted code fills them all. */
export function OtpInput({ value, onChange, onComplete, disabled, invalid, kind = 'digits', length = kind === 'email' ? EMAIL_CODE_LENGTH : 6, autoFocus, testId }: OtpInputProps) {
  const refs = useRef<(HTMLInputElement | null)[]>([]);
  const digits = Array.from({ length }, (_, i) => value[i] ?? '');
  useEffect(() => {
    if (autoFocus) refs.current[0]?.focus();
  }, [autoFocus]);
  // When the code is cleared after a wrong try, go back to the first box.
  useEffect(() => {
    if (value === '' && document.activeElement && refs.current.includes(document.activeElement as HTMLInputElement)) refs.current[0]?.focus();
  }, [value]);

  const commit = (next: string, focusAt: number) => {
    const clean = cleanCode(next, kind).slice(0, length);
    onChange(clean);
    refs.current[Math.min(focusAt, length - 1)]?.focus();
    if (clean.length === length) onComplete(clean);
  };
  const onKey = (i: number, e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace') {
      e.preventDefault();
      if (digits[i]) commit(value.slice(0, i) + value.slice(i + 1), i);
      else if (i > 0) commit(value.slice(0, i - 1) + value.slice(i), i - 1);
    } else if (e.key === 'ArrowLeft' && i > 0) {
      e.preventDefault();
      refs.current[i - 1]?.focus();
    } else if (e.key === 'ArrowRight' && i < length - 1) {
      e.preventDefault();
      refs.current[i + 1]?.focus();
    }
  };
  const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const text = cleanCode(e.clipboardData.getData('text'), kind);
    if (!text) return;
    e.preventDefault();
    commit(text, text.length);
  };
  return (
    <div className={clsx('auth-otp', kind === 'email' && 'auth-otp--email', invalid && 'auth-otp--invalid')} role="group" aria-label={kind === 'email' ? `${length}-character code` : `${length}-digit code`}>
      {digits.map((d, i) => (
        <input
          key={i} ref={(el) => { refs.current[i] = el; }} data-testid={i === 0 ? testId : undefined} className={clsx('auth-otp__cell', d && 'auth-otp__cell--filled')}
          value={d} inputMode={kind === 'email' ? 'text' : 'numeric'} pattern={kind === 'email' ? undefined : '[0-9]*'} autoCapitalize={kind === 'email' ? 'characters' : undefined} spellCheck={false}
          maxLength={length} autoComplete={i === 0 ? 'one-time-code' : 'off'} disabled={disabled}
          aria-label={`${kind === 'email' ? 'Character' : 'Digit'} ${i + 1} of ${length}`} aria-invalid={invalid || undefined}
          onFocus={(e) => e.target.select()}
          onChange={(e) => {
            const typed = cleanCode(e.target.value, kind);
            if (!typed) return;
            // More than one character means autofill or a paste the browser turned into input.
            if (typed.length > 1) commit(typed.length >= length ? typed : value.slice(0, i) + typed, i + typed.length);
            else commit(value.slice(0, i) + typed + value.slice(i + 1), i + 1);
          }}
          onKeyDown={(e) => onKey(i, e)} onPaste={onPaste}
        />
      ))}
    </div>
  );
}

export interface Strength {
  /** 0 (too short) to 4 (strong). */
  score: 0 | 1 | 2 | 3 | 4;
  label: string;
  hint: string;
}

const COMMON = /^(password|passw0rd|qwerty|letmein|welcome|admin|moonpie|moon-pie|iloveyou|abc123|123456)/i;

/** A plain strength estimate: length first, then variety. The server only insists on 10 characters. */
export function passwordStrength(pw: string, username = ''): Strength {
  if (pw.length === 0) return { score: 0, label: '', hint: 'At least 10 characters. A few random words work well.' };
  if (pw.length < 10) return { score: 0, label: 'Too short', hint: `${10 - pw.length} more ${10 - pw.length === 1 ? 'character' : 'characters'} to go.` };
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length;
  const unique = new Set(pw.toLowerCase()).size;
  let points = 1;
  if (pw.length >= 14) points++;
  if (pw.length >= 20) points++;
  if (classes >= 3) points++;
  if (classes === 4 && pw.length >= 12) points++;
  if (unique < 6 || COMMON.test(pw) || /^(.)\1+$/.test(pw) || (username.length >= 3 && pw.toLowerCase().includes(username.toLowerCase()))) points = 1;
  const score = Math.min(4, points) as 1 | 2 | 3 | 4;
  const label = ['', 'Weak', 'Fair', 'Good', 'Strong'][score] as string;
  const hint = score === 1 ? 'Easy to guess. Make it longer or less predictable.' : score === 2 ? 'It will do. Longer is better.' : score === 3 ? 'A good password.' : 'A strong password.';
  return { score, label, hint };
}

export function StrengthMeter({ strength }: { strength: Strength }) {
  return (
    <div className={clsx('auth-strength', `auth-strength--${strength.score}`)} aria-live="polite">
      <div className="auth-strength__bars" aria-hidden>
        {[1, 2, 3, 4].map((n) => <span key={n} className={clsx('auth-strength__bar', strength.score >= n && 'auth-strength__bar--on')} />)}
      </div>
      <span className="auth-strength__text">
        {strength.label && <b>{strength.label}. </b>}
        {strength.hint}
      </span>
    </div>
  );
}

export function FeatureChip({ icon, title, text }: { icon: ReactNode; title: string; text: string }) {
  return (
    <div className="auth-chip">
      <span className="auth-chip__icon">{icon}</span>
      <span className="auth-chip__text">
        <b>{title}</b>
        <span>{text}</span>
      </span>
    </div>
  );
}
