/** The message box of the agent composers: grows with its text, sends on Enter, never on an input-method confirm. */
import { useLayoutEffect, useRef, type Ref } from 'react';
import { isSendKey } from './lib/composer';

export function ComposerInput({ value, onChange, onSend, placeholder, label, maxLength = 200_000, maxHeight = 180, ref, testId }: {
  value: string;
  onChange: (text: string) => void;
  onSend: () => void;
  placeholder: string;
  label: string;
  maxLength?: number;
  maxHeight?: number;
  ref?: Ref<HTMLTextAreaElement>;
  testId?: string;
}) {
  const own = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    const el = own.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(maxHeight, el.scrollHeight)}px`;
  }, [value, maxHeight]);
  const setRef = (el: HTMLTextAreaElement | null): void => {
    own.current = el;
    if (typeof ref === 'function') ref(el);
    else if (ref) ref.current = el;
  };
  return (
    <textarea
      ref={setRef}
      className="ag-composer__input"
      rows={1}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      aria-label={label}
      maxLength={maxLength}
      {...(testId ? { 'data-testid': testId } : {})}
      onKeyDown={(e) => {
        if (isSendKey({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing, keyCode: e.nativeEvent.keyCode })) {
          e.preventDefault();
          onSend();
        }
      }}
    />
  );
}
