import { Checkbox } from '../components/core';

/** What someone confirms before a video of a real person is made (avatar profiles; the same step for a recast). */
export const AVATAR_CONSENT_LABEL = 'This is me, or the person agreed to have videos of them made.';

export interface ConsentCheckProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** The promise, in one sentence. Default: the avatar studio's. */
  label?: string;
  disabled?: boolean;
}

/**
 * The consent step for videos of real people: one box that must be ticked before anything is made. The server
 * refuses the request without it (`consent: true`) and keeps when and by whom it was given.
 */
export function ConsentCheck({ checked, onChange, label = AVATAR_CONSENT_LABEL, disabled }: ConsentCheckProps) {
  return <Checkbox data-testid="consent-check" checked={checked} onChange={onChange} label={label} disabled={disabled} />;
}
