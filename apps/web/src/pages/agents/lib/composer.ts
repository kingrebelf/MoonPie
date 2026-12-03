/** Keyboard rules of the agent composers (the session's and a swarm worker's). */

export interface SendKeyEvent {
  key: string;
  shiftKey: boolean;
  /** `KeyboardEvent.isComposing`: an input method (Japanese, Chinese, Korean…) is still composing. */
  isComposing?: boolean;
  /** Safari reports the Enter that confirms a composition as keyCode 229 with `isComposing` false. */
  keyCode?: number;
}

/** Enter sends, Shift+Enter is a new line, and the Enter that confirms an input-method composition does neither. */
export function isSendKey(e: SendKeyEvent): boolean {
  return e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229;
}
