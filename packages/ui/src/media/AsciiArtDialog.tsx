/**
 * "ASCII art" for a library picture, shared by the web Studio and the desktop app: the picture redrawn as
 * photorealistic ASCII art with a live preview (the same rules as the server, @moonpie/ui/ascii), a palette, the
 * detail and the edge sharpening. Saving is the host's: `POST /v1/images/{id}/ascii` with `onSave`'s body makes a
 * new library image (the original stays as it is). "Copy text" puts the characters of the preview on the clipboard.
 */
import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Save, Terminal } from 'lucide-react';
import { ASCII_COLUMNS, ASCII_CONTRAST, ASCII_PALETTES, ASCII_PALETTE_LABELS, ASCII_PALETTE_RGB, asciiSize } from '@moonpie/shared';
import type { AsciiPalette, AsciiRequest } from '@moonpie/shared';
import { Button, Callout, Field, Input, Slider } from '../components/core';
import { Dialog } from '../components/overlays';
import { LogoLoader } from '../brand';
import { AsciiPainter } from '../ascii';
import { copyText } from '../lib/clipboard';
import './image-editor.css';

export interface AsciiArtDialogProps {
  open: boolean;
  onClose: () => void;
  /** The picture as an object or data URL (so the preview canvas may read it); null while it loads. */
  src: string | null;
  loadError?: string | null;
  /** The stored picture's size, for the size of the result. */
  size?: { width: number; height: number } | null;
  /** The new image defaults to "<name> (ASCII)". */
  sourceName: string;
  /** Save: `POST /v1/images/{id}/ascii` with this body. Throw to show why; the dialog closes when it resolves. */
  onSave: (body: AsciiRequest) => Promise<void>;
  errorText?: (e: unknown) => string;
}

const fallbackError = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const rgb = (c: readonly number[]): string => `rgb(${c.join(' ')})`;

export function AsciiArtDialog({ open, onClose, src, loadError = null, size = null, sourceName, onSave, errorText = fallbackError }: AsciiArtDialogProps) {
  const [palette, setPalette] = useState<AsciiPalette>('cyan');
  const [columns, setColumns] = useState<number>(ASCII_COLUMNS.default);
  const [contrast, setContrast] = useState<number>(ASCII_CONTRAST.default);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const painter = useRef<AsciiPainter | null>(null);
  const grid = useRef<{ columns: number; rows: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    setPalette('cyan'); setColumns(ASCII_COLUMNS.default); setContrast(ASCII_CONTRAST.default); setError(null); setBusy(false); setCopied(false);
    setName(`${sourceName} (ASCII)`.slice(0, 80));
  }, [open, sourceName]);

  useEffect(() => {
    setImg(null);
    if (!src) return;
    const el = new Image();
    el.onload = () => setImg(el);
    el.src = src;
    return () => { el.onload = null; };
  }, [src]);

  // The preview: redrawn whenever a setting changes (a few milliseconds).
  useEffect(() => {
    if (!img || !canvas.current) return;
    painter.current ??= new AsciiPainter();
    grid.current = painter.current.paint(img, img.naturalWidth, img.naturalHeight, canvas.current, { palette, columns, contrast });
  }, [img, palette, columns, contrast, open]);

  const natural = img ? { width: img.naturalWidth, height: img.naturalHeight } : null;
  const out = asciiSize((size ?? natural)?.width ?? 0, (size ?? natural)?.height ?? 0, columns);

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSave({ columns, palette, contrast, name: name.trim() || null });
      setBusy(false);
      onClose();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!painter.current || !grid.current) return;
    if (await copyText(painter.current.text(grid.current.columns, grid.current.rows))) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } else setError('Could not copy the text: this browser did not allow it.');
  };

  return (
    <Dialog
      open={open}
      onClose={busy ? () => {} : onClose}
      className="mp-ied-dialog"
      title={<span className="mp-ied__title"><Terminal size={18} aria-hidden /> ASCII art</span>}
      description="Redraw the picture with letters, numbers and signs: each character is picked for its shape, so faces stay recognisable. The original stays as it is: the result is saved as a new image."
      width={1100}
      footer={
        <>
          <Button variant="ghost" icon={copied ? <Check size={15} /> : <Copy size={15} />} disabled={!img || busy} onClick={() => void copy()} className="mp-ied__reset" data-testid="ascii-copy" title="Copy the characters of the preview">{copied ? 'Copied' : 'Copy text'}</Button>
          <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" icon={<Save size={15} />} loading={busy} disabled={!src} onClick={() => void save()} data-testid="ascii-save">Save as new image</Button>
        </>
      }
    >
      <div className="mp-ied" data-testid="ascii-dialog">
        <div className="mp-ied__stage mp-ascii__stage">
          {!img && <div className="mp-ied__wait">{loadError ? <Callout tone="danger" title="Could not load the picture">{loadError}</Callout> : <LogoLoader size={44} label="Loading the picture…" />}</div>}
          <canvas ref={canvas} className="mp-ascii__preview" hidden={!img} aria-label="Preview of the ASCII art" role="img" data-testid="ascii-preview" />
          {out && (
            <div className="mp-ied__dims mp-num" aria-live="polite">
              <span>{out.columns} × {out.rows} characters</span>
              <strong title="The new picture">{out.width} × {out.height}</strong>
            </div>
          )}
        </div>

        <div className="mp-ied__panel">
          <div className="mp-ied__body">
            <h4 className="mp-eyebrow">Colours</h4>
            <div className="mp-ied__formats" role="radiogroup" aria-label="Colours">
              {ASCII_PALETTES.map((p) => {
                const c = ASCII_PALETTE_RGB[p];
                return (
                  <button key={p} type="button" role="radio" aria-checked={palette === p} className={`mp-ied__opt mp-ied__format${palette === p ? ' is-on' : ''}`} onClick={() => setPalette(p)} data-testid={`ascii-palette-${p}`}>
                    <span className="mp-ascii__swatch" aria-hidden style={{ background: rgb(c.bg), color: c.ink ? rgb(c.ink) : undefined }}>{c.ink ? 'A#' : <span className="mp-ascii__rainbow">A#</span>}</span>
                    <small>{ASCII_PALETTE_LABELS[p]}</small>
                  </button>
                );
              })}
            </div>
            <Slider label="Detail" value={columns} min={ASCII_COLUMNS.min} max={ASCII_COLUMNS.max} step={10} onChange={setColumns} format={(v) => `${v} characters across`} />
            <Slider label="Sharper edges" value={contrast} min={ASCII_CONTRAST.min} max={ASCII_CONTRAST.max} step={0.1} onChange={setContrast} format={(v) => v.toFixed(1)} />
            <p className="mp-ied__hint">More characters show finer detail (a face reads best from about 120). Fewer look more like text. The preview is the result, smaller.</p>
          </div>
          <Field label="Name of the new image" hint={`${name.length} / 80`}>
            <Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder={`${sourceName} (ASCII)`} />
          </Field>
          {error && <Callout tone="danger" title="Could not save">{error}</Callout>}
        </div>
      </div>
    </Dialog>
  );
}
