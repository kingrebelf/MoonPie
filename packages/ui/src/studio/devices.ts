/**
 * Which microphone and camera to record with (UI-F07). The choice is remembered in this browser per kind and used by
 * every recorder (voice clone and profile, avatar recorder, live avatar); a device that is gone falls back to the
 * system default.
 */
import { useCallback, useEffect, useState } from 'react';

export type InputKind = 'audioinput' | 'videoinput';

export interface InputDevice {
  deviceId: string;
  label: string;
}

const KEY: Record<InputKind, string> = { audioinput: 'moonpie.input.microphone', videoinput: 'moonpie.input.camera' };

export function preferredInputDevice(kind: InputKind): string | null {
  try {
    return globalThis.localStorage?.getItem(KEY[kind]) || null;
  } catch {
    return null;
  }
}

export function setPreferredInputDevice(kind: InputKind, deviceId: string | null): void {
  try {
    if (deviceId) globalThis.localStorage?.setItem(KEY[kind], deviceId);
    else globalThis.localStorage?.removeItem(KEY[kind]);
  } catch {
    /* storage unavailable: the choice lasts for this page only */
  }
  for (const fn of listeners) fn();
}
const listeners = new Set<() => void>();

/**
 * Constraints with the chosen device. `exact` would fail when the device is gone, so the device is `ideal` and the
 * browser falls back to another one. `true` / undefined constraints become an object.
 */
export function withDevice(constraints: MediaTrackConstraints | boolean | undefined, deviceId: string | null | undefined): MediaTrackConstraints | boolean {
  if (!deviceId) return constraints ?? true;
  const base = typeof constraints === 'object' ? constraints : {};
  return { ...base, deviceId: { ideal: deviceId } };
}

/** Names for devices the browser lists without a label (before the first permission): "Microphone 2". */
export function labelDevices(list: readonly { deviceId: string; label: string; kind: string }[], kind: InputKind): InputDevice[] {
  const noun = kind === 'audioinput' ? 'Microphone' : 'Camera';
  return list
    .filter((d) => d.kind === kind && d.deviceId && d.deviceId !== 'communications')
    .map((d, i) => ({ deviceId: d.deviceId, label: d.deviceId === 'default' ? `System default${d.label ? ` (${d.label.replace(/^Default - /, '')})` : ''}` : d.label || `${noun} ${i + 1}` }));
}

/** The devices of one kind and the remembered choice; re-read when devices come and go or a permission is granted. */
export function useInputDevices(kind: InputKind) {
  const [devices, setDevices] = useState<InputDevice[]>([]);
  const [selected, setSelected] = useState<string | null>(() => preferredInputDevice(kind));
  const refresh = useCallback(async () => {
    const md = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices;
    if (!md?.enumerateDevices) return;
    try {
      setDevices(labelDevices(await md.enumerateDevices(), kind));
    } catch {
      setDevices([]);
    }
  }, [kind]);
  useEffect(() => {
    void refresh();
    const md = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices;
    const sync = () => setSelected(preferredInputDevice(kind));
    listeners.add(sync);
    md?.addEventListener?.('devicechange', refresh);
    return () => {
      listeners.delete(sync);
      md?.removeEventListener?.('devicechange', refresh);
    };
  }, [kind, refresh]);
  const select = useCallback((id: string | null) => setPreferredInputDevice(kind, id), [kind]);
  // A remembered device that is no longer listed is not "selected": the system default is used.
  const current = selected && devices.some((d) => d.deviceId === selected) ? selected : null;
  return { devices, selected: current, select, refresh };
}
