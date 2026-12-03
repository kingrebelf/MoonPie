import { useMemo } from 'react';
import { encodeQr, qrPath } from '../pages/auth/qr';
import './address-qr.css';

/** A QR code of an address (a server URL, a deep link), drawn in the browser. Dark on white so every scanner reads it. */
export function AddressQr({ text, size = 148, label, testId }: { text: string; size?: number; label: string; testId?: string }) {
  const { d, n } = useMemo(() => {
    try {
      const qr = encodeQr(text);
      return { d: qrPath(qr, 3), n: qr.size + 6 };
    } catch {
      return { d: '', n: 0 };
    }
  }, [text]);
  if (!d) return null;
  return (
    <svg viewBox={`0 0 ${n} ${n}`} width={size} height={size} shapeRendering="crispEdges" role="img" aria-label={label} data-testid={testId} style={{ borderRadius: 10, display: 'block' }}>
      <rect width={n} height={n} rx={1.2} className="mp-qr__paper" />
      <path d={d} className="mp-qr__ink" />
    </svg>
  );
}
