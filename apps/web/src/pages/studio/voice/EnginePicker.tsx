import { useState } from 'react';
import { ChevronDown, ChevronUp, Cpu, Lock, ShieldAlert } from 'lucide-react';
import { Lbl } from '../formParts';
import { GeneratorAvatar } from '../../models/parts';
import { Badge, Button, Checkbox, Dialog } from '@moonpie/ui';
import type { VoiceEngine } from '@moonpie/shared';
import { acceptLicence, engineBlocked, engineFacts, licenceAccepted } from '@moonpie/ui/studio';
import type { EngineChoice, EngineRow, VoiceKind } from '@moonpie/ui/studio';

const AUTO_SUMMARY = 'Chatterbox for a cloned voice, Kokoro for a built-in voice or a blend.';

/**
 * The speech engine: every engine this server knows, with an honest line about each. Engines the server cannot run
 * are greyed out with the reason (they can be opened to see their controls, not spoken with); an engine with licence conditions asks for them to be accepted once.
 */
export function EnginePicker({ rows, choice, engine, kind, onChange }: { rows: readonly EngineRow[]; choice: EngineChoice; engine: VoiceEngine; kind: VoiceKind; onChange: (choice: EngineChoice) => void }) {
  const [open, setOpen] = useState(false);
  const [gate, setGate] = useState<EngineRow | null>(null);
  const [agreed, setAgreed] = useState(false);
  const current = engineFacts(engine, rows);

  const pick = (row: EngineRow | null) => {
    if (!row) {
      onChange('auto');
      setOpen(false);
      return;
    }
    // An engine the server cannot run may still be looked at (its controls show; Speak says why it is off).
    if (row.commercial_use !== 'yes' && row.licence_note && !licenceAccepted(row.id)) {
      setAgreed(false);
      setGate(row);
      return;
    }
    onChange(row.id);
    setOpen(false);
  };

  const card = (row: EngineRow | null) => {
    const id = row?.id ?? 'auto';
    const on = (row ? choice === row.id : choice === 'auto');
    const blocked = row ? engineBlocked(row) : null;
    const misfit = row && ((kind === 'blend' && row.id !== 'kokoro') || (kind === 'clone' && row.id === 'kokoro'));
    return (
      <button
        key={id}
        type="button"
        role="radio"
        aria-checked={on}
        className={`vs-engine-card${on ? ' is-on' : ''}${blocked ? ' is-off' : ''}`}
        data-testid={`voice-engine-${id}`}
        data-available={blocked ? 'false' : 'true'}
        onClick={() => pick(row)}
      >
        <span className="vs-engine-card__top">
          {row && <GeneratorAvatar kind="voice" id={row.id} name={row.label} size={22} kindBadge={false} />}
          <b>{row?.label ?? 'Auto'}</b>
          {row && !row.builtin_voices && <Badge size="sm" tone="neutral">cloned voices only</Badge>}
          {row && row.commercial_use === 'no' && <Badge size="sm" tone="warn" icon={<ShieldAlert size={11} />}>non-commercial</Badge>}
          {blocked && <Badge size="sm" tone="neutral" icon={<Lock size={11} />}>not available</Badge>}
        </span>
        <span className="vs-engine-card__sum">{blocked ?? row?.summary ?? AUTO_SUMMARY}</span>
        {misfit && !blocked && <span className="vs-engine-card__sum vs-engine-card__warn">{row?.id === 'kokoro' ? 'Choosing it switches to a built-in voice.' : 'Blends are Kokoro voices: choosing it switches voice.'}</span>}
      </button>
    );
  };

  return (
    <section className="vs-engines" aria-labelledby="vs-engine-title" data-testid="voice-engine" data-engine={engine}>
      <header className="vs-section__head">
        <h3 id="vs-engine-title"><Lbl icon={Cpu}>Engine</Lbl></h3>
        <Button type="button" size="sm" variant="ghost" iconRight={open ? <ChevronUp size={14} /> : <ChevronDown size={14} />} aria-expanded={open} aria-controls="vs-engine-list" onClick={() => setOpen((o) => !o)} data-testid="voice-engine-change">{open ? 'Done' : 'Change'}</Button>
      </header>
      <p className="vs-engine-now">
        <Badge tone={engine === 'kokoro' ? 'info' : 'accent'} size="sm" data-testid="voice-engine-badge">{current.label}{choice === 'auto' ? ' (auto)' : ''}</Badge>
        <span className="vs-note vs-note--muted">{current.summary}</span>
      </p>
      {open && (
        <div id="vs-engine-list" className="vs-engine-list" role="radiogroup" aria-label="Speech engine">
          {card(null)}
          {rows.map((row) => card(row))}
        </div>
      )}
      <Dialog
        open={!!gate}
        onClose={() => setGate(null)}
        title={gate ? `${gate.label}: licence conditions` : ''}
        width={480}
        footer={<>
          <Button variant="ghost" onClick={() => setGate(null)}>Cancel</Button>
          <Button variant="primary" disabled={!agreed} data-testid="voice-licence-accept" onClick={() => {
            if (!gate) return;
            acceptLicence(gate.id);
            onChange(gate.id);
            setGate(null);
            setOpen(false);
          }}>Use {gate?.label}</Button>
        </>}
      >
        <div className="vs-clone" data-testid="voice-licence-gate">
          <p className="vs-note">{gate?.licence_note}</p>
          <p className="vs-note vs-note--muted">Licence: {gate?.licence}</p>
          <div className="vs-consent">
            <Checkbox checked={agreed} onChange={setAgreed} label="I will use it for non-commercial purposes only." />
          </div>
        </div>
      </Dialog>
    </section>
  );
}
