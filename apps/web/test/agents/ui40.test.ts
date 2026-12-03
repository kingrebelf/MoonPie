import { describe, expect, it } from 'vitest';
import { isSendKey } from '../../src/pages/agents/lib/composer';
import { checkpointsAfterError } from '../../src/pages/agents/lib/checkpoints';

describe('agent composers: Enter sends, an input-method confirm does not', () => {
  it('sends on Enter only', () => {
    expect(isSendKey({ key: 'Enter', shiftKey: false })).toBe(true);
    expect(isSendKey({ key: 'Enter', shiftKey: true })).toBe(false);
    expect(isSendKey({ key: 'a', shiftKey: false })).toBe(false);
  });
  it('ignores the Enter that confirms a composition (and Safari\'s keyCode 229)', () => {
    expect(isSendKey({ key: 'Enter', shiftKey: false, isComposing: true })).toBe(false);
    expect(isSendKey({ key: 'Enter', shiftKey: false, isComposing: false, keyCode: 229 })).toBe(false);
    expect(isSendKey({ key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13 })).toBe(true);
  });
});

describe('revert buttons after a failed checkpoint load', () => {
  const disabled = { enabled: false, turns: [] };
  const shown = { enabled: true, turns: [{ id: 'cp_abcdef' }] };
  it('hides them only on 404 (a server without undo)', () => {
    expect(checkpointsAfterError({ status: 404 }, shown, disabled)).toBe(disabled);
  });
  it('keeps what was shown on a network blip or a server error', () => {
    expect(checkpointsAfterError(new TypeError('Failed to fetch'), shown, disabled)).toBe(shown);
    expect(checkpointsAfterError({ status: 503 }, shown, disabled)).toBe(shown);
    expect(checkpointsAfterError({ status: 0 }, null, disabled)).toBeNull();
  });
});
