/**
 * A small JSON Schema form renderer for the settings pages. Give it a path into the config and it draws the right
 * control for the schema found there (`GET /api/settings/schema`): switch, select, number, text, chips, a table for
 * lists of objects, a key/value editor for records, a fieldset for nested objects and a JSON editor for anything
 * open-ended. Label, help text, default, limits and unit all come from the schema node.
 */
import { Fragment, useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { ChevronRight, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { Badge, Button, ChipInput, Field, IconButton, Input, Select, Switch, Textarea, Tooltip } from '@moonpie/ui';
import { FormCtx, useFormApi, useSettingsDraft, type FormApi } from './draft';
import { helpAt } from './help';
import { helpFor, helpKeyFor } from '@moonpie/shared/help';
import { SettingLabel, SettingTip } from '../../components/SettingHelp';
import { choices, clone, getAt, humanValue, isObj, itemsOf, kindOf, labelOf, maxOf, nullable, numberChoices, pathKey, plain, same, schemaAt, setAt, showValue, types, unitOf, validate, type Path, type Problem, type SchemaNode } from './schema';

/** Help text from the schema: `code` spans are drawn as code. */
export function Described({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`)/g);
  return <>{parts.map((p, i) => (p.startsWith('`') && p.endsWith('`') && p.length > 2 ? <code key={i}>{p.slice(1, -1)}</code> : <Fragment key={i}>{p}</Fragment>))}</>;
}

/** "Default 10 s · 1 to 65535": what the schema says about a field, under its help text. */
function limitsLine(s: SchemaNode, unit: string | undefined): string {
  const bits: string[] = [];
  const u = unit ? ` ${unit}` : '';
  if (s.default !== undefined && !isObj(s.default) && !(Array.isArray(s.default) && (s.default.length > 3 || s.default.some((v) => typeof v === 'object')))) bits.push(`Default ${showValue(s.default)}${typeof s.default === 'number' ? u : ''}`);
  const max = maxOf(s);
  if (s.minimum !== undefined && max !== undefined) bits.push(`${s.minimum} to ${max}`);
  else if (s.minimum !== undefined) bits.push(`at least ${s.minimum}`);
  else if (max !== undefined) bits.push(`at most ${max}`);
  if (s.minLength !== undefined && s.minLength > 1) bits.push(`at least ${s.minLength} characters`);
  return bits.join(' · ');
}

export interface FieldOptions {
  /** Overrides the schema found at `path` (a parent that already holds its child's node passes it down). */
  schema?: SchemaNode;
  label?: ReactNode;
  /** Help for a field whose schema has no description. */
  help?: string;
  unit?: string;
  /** Why the field cannot be edited (a role without the scope, a value another route owns). */
  readOnly?: string | false;
  /** Drawn inside a table cell: no label, no help. */
  bare?: boolean;
}

interface Resolved {
  /** Name of the control when it has no visible label (a table cell). */
  ariaLabel?: string;
  s: SchemaNode;
  key: string;
  id: string;
  label: ReactNode;
  unit: string | undefined;
  value: unknown;
  /** The value on the server (undefined when the key is not in the config there). */
  base: unknown;
  error: string | undefined;
  disabled: boolean;
  /** Emptying the field may drop the value (to `null` when the schema allows it, else the key goes away). */
  clearable: boolean;
  testId: string;
  /** The full config path, for the help registry. */
  helpPath: Path;
  /** Registry key of the setting's help entry, when it has one. */
  helpKey: string | null;
}

function useField(path: Path, o: FieldOptions): Resolved | null {
  const d = useFormApi();
  const id = useId();
  const found = o.schema ?? schemaAt(d.schema, path);
  if (!found) return null;
  // The one-line summary of the help registry is the text under the label; without an entry, the schema's own
  // description, then the sentence of `help.ts` for that config path.
  const full = [...(d.root ?? []), ...path];
  const summary = helpFor(full)?.summary;
  const text = summary ?? found.description ?? o.help ?? helpAt(full);
  const s = text && text !== found.description ? { ...plain(found), description: text } : plain(found);
  const key = String(path[path.length - 1] ?? '');
  return {
    s, key, id,
    label: o.label ?? labelOf(key, s),
    unit: o.unit ?? unitOf(key),
    value: d.get(path),
    base: getAt(d.server, path),
    error: d.problemAt(path),
    disabled: !!o.readOnly,
    clearable: nullable(s) || d.mode === 'replace' || getAt(d.server, path) === undefined,
    testId: `field-${pathKey(path)}`,
    helpPath: full,
    helpKey: helpKeyFor(full),
  };
}

/** The "Reset" button beside a label, when the schema has a default and the value differs from it. */
function ResetAction({ path, s, value, disabled }: { path: Path; s: SchemaNode; value: unknown; disabled: boolean }) {
  const { set } = useFormApi();
  if (disabled || s.default === undefined || value === undefined || same(value, s.default)) return null;
  return (
    <Tooltip content={`Reset to the default: ${showValue(s.default)}`}>
      <button type="button" className="set-reset" aria-label="Reset to the default" data-testid={`reset-${pathKey(path)}`} onClick={() => set(path, structuredClone(s.default))}>
        <RotateCcw size={12} aria-hidden /> Reset
      </button>
    </Tooltip>
  );
}

function hintOf(s: SchemaNode, help: string | undefined, unit: string | undefined, value: unknown): ReactNode {
  const text = s.description ?? help;
  const limits = limitsLine(s, unit);
  const human = humanValue(value, unit);
  if (!text && !limits && !human) return undefined;
  return (
    <>
      {text && <Described text={text} />}
      {(limits || human) && <span className="set-limits">{[human ? `= ${human}` : '', limits].filter(Boolean).join(' · ')}</span>}
    </>
  );
}

/* ---------------- scalar controls ---------------- */

function NumberControl({ path, f }: { path: Path; f: Resolved }) {
  const { set, setLocalProblem } = useFormApi();
  const [text, setText] = useState<string | null>(null);
  const key = pathKey(path);
  useEffect(() => setText(null), [f.value]);
  useEffect(() => () => setLocalProblem(key, null), [key, setLocalProblem]);
  const canClear = f.clearable;
  const integer = types(f.s).includes('integer');
  const shown = text ?? (typeof f.value === 'number' ? String(f.value) : '');
  return (
    <Input
      id={f.id} data-testid={f.testId} aria-label={f.ariaLabel} aria-describedby={f.error ? `${f.id}-msg` : undefined} type="number" inputMode={integer ? 'numeric' : 'decimal'} step={integer ? 1 : 'any'} min={f.s.minimum} max={maxOf(f.s)}
      value={shown} disabled={f.disabled} invalid={!!f.error}
      placeholder={f.s.default !== undefined && f.s.default !== null ? String(f.s.default) : nullable(f.s) ? 'Not set' : undefined}
      suffix={f.unit ? <span className="set-unit">{f.unit}</span> : undefined}
      onChange={(e) => {
        const t = e.target.value;
        setText(t);
        if (t.trim() === '') {
          if (canClear) {
            setLocalProblem(key, null);
            set(path, nullable(f.s) ? null : undefined);
          } else setLocalProblem(key, 'needs a number');
          return;
        }
        const n = Number(t);
        if (!Number.isFinite(n)) return setLocalProblem(key, 'needs a number');
        setLocalProblem(key, null);
        set(path, n);
      }}
      onBlur={() => {
        setText(null);
        setLocalProblem(key, null);
      }}
    />
  );
}

function StringControl({ path, f }: { path: Path; f: Resolved }) {
  const { set } = useFormApi();
  const canClear = f.clearable;
  const long = typeof f.value === 'string' && f.value.length > 60;
  return (
    <Input
      id={f.id} data-testid={f.testId} aria-label={f.ariaLabel} aria-describedby={f.error ? `${f.id}-msg` : undefined} value={typeof f.value === 'string' ? f.value : ''} disabled={f.disabled} invalid={!!f.error} spellCheck={false} autoComplete="off"
      className={clsx(long && 'mp-mono')} title={long ? String(f.value) : undefined}
      placeholder={typeof f.s.default === 'string' && f.s.default ? f.s.default : nullable(f.s) ? 'Not set' : undefined}
      onChange={(e) => set(path, e.target.value === '' && canClear ? (nullable(f.s) ? null : undefined) : e.target.value)}
    />
  );
}

function ChoiceControl({ path, f, size }: { path: Path; f: Resolved; size?: 'sm' | 'md' }) {
  const { set } = useFormApi();
  const options = choices(f.s) ?? [];
  const unset = f.value === undefined || f.value === null;
  const list = [
    ...(unset || nullable(f.s) ? [{ value: '', label: nullable(f.s) ? 'Not set' : `Default${typeof f.s.default === 'string' ? ` (${f.s.default})` : ''}` }] : []),
    ...options.map((v) => ({ value: v, label: v })),
    ...(typeof f.value === 'string' && !options.includes(f.value) ? [{ value: f.value, label: `${f.value} (not allowed)` }] : []),
  ];
  return (
    <Select
      id={f.id} data-testid={f.testId} aria-describedby={f.error ? `${f.id}-msg` : undefined} size={size} value={typeof f.value === 'string' ? f.value : ''} disabled={f.disabled} options={list}
      aria-label={f.ariaLabel ?? (typeof f.label === 'string' ? f.label : undefined)} aria-invalid={f.error ? true : undefined}
      onChange={(v) => set(path, v === '' ? (nullable(f.s) ? null : undefined) : v)}
    />
  );
}

/** A closed list of numbers (`gpus_per_replica`: 0, 1, 2). */
function NumberChoiceControl({ path, f, size }: { path: Path; f: Resolved; size?: 'sm' | 'md' }) {
  const { set } = useFormApi();
  const options = numberChoices(f.s) ?? [];
  const unset = typeof f.value !== 'number';
  return (
    <Select
      id={f.id} data-testid={f.testId} aria-describedby={f.error ? `${f.id}-msg` : undefined} size={size} value={unset ? '' : String(f.value)} disabled={f.disabled}
      options={[...(unset || f.clearable ? [{ value: '', label: typeof f.s.default === 'number' ? `Default (${f.s.default})` : 'Not set' }] : []), ...options.map((v) => ({ value: String(v), label: String(v) }))]}
      aria-label={f.ariaLabel ?? (typeof f.label === 'string' ? f.label : undefined)} aria-invalid={f.error ? true : undefined}
      onChange={(v) => set(path, v === '' ? (nullable(f.s) ? null : undefined) : Number(v))}
    />
  );
}

function ScalarControl({ path, f, size }: { path: Path; f: Resolved; size?: 'sm' | 'md' }) {
  const { set } = useFormApi();
  const kind = kindOf(f.s);
  if (kind === 'choice') return <ChoiceControl path={path} f={f} size={size} />;
  if (kind === 'numchoice') return <NumberChoiceControl path={path} f={f} size={size} />;
  if (kind === 'number') return <NumberControl path={path} f={f} />;
  if (kind === 'boolean') {
    return (
      <span data-testid={f.testId}>
        <Switch checked={typeof f.value === 'boolean' ? f.value : f.s.default === true} disabled={f.disabled} onChange={(v) => set(path, v)} aria-label={f.ariaLabel ?? (typeof f.label === 'string' ? f.label : undefined)} />
      </span>
    );
  }
  return <StringControl path={path} f={f} />;
}

/* ---------------- composite controls ---------------- */

/** A fresh value for a schema: its default, else the smallest thing that is valid. */
function blank(s: SchemaNode): unknown {
  if (s.default !== undefined) return structuredClone(s.default);
  const kind = kindOf(s);
  if (kind === 'choice') return choices(s)?.[0] ?? '';
  if (kind === 'number') return s.minimum ?? 0;
  if (kind === 'boolean') return false;
  if (kind === 'string') return '';
  if (kind === 'numchoice') return numberChoices(s)?.[0] ?? 0;
  if (kind === 'strings' || kind === 'numbers' || kind === 'rows' || kind === 'tuples' || kind === 'list') return [];
  if (kind === 'record' || kind === 'map' || kind === 'json') return {};
  // A new object starts with what the schema requires; everything else keeps the server's default until it is set.
  if (kind === 'group') return Object.fromEntries((s.required ?? []).filter((k) => s.properties?.[k]).map((k) => [k, blank(s.properties?.[k] as SchemaNode)]));
  return {};
}

/** A list of objects (the listeners): one row per entry, one column per property. */
function RowsControl({ path, f }: { path: Path; f: Resolved }) {
  const { set } = useFormApi();
  const item = itemsOf(f.s) as SchemaNode;
  const cols = Object.entries(item.properties ?? {});
  const rows = Array.isArray(f.value) ? (f.value as unknown[]) : [];
  const min = f.s.minItems ?? 0;
  return (
    <div className="set-rows" data-testid={f.testId}>
      <div className="set-rows__table" role="table" aria-label={f.ariaLabel ?? (typeof f.label === 'string' ? f.label : undefined)} style={{ '--_cols': cols.length } as React.CSSProperties}>
        <div className="set-rows__head" role="row">
          {cols.map(([k, p]) => <span key={k} role="columnheader">{labelOf(k, p)}<SettingTip path={[...f.helpPath, 0, k]} label={labelOf(k, p)} /></span>)}
          <span />
        </div>
        {rows.map((_, i) => (
          <div className="set-rows__row" role="row" key={i}>
            {cols.map(([k, p]) => (
              <span role="cell" key={k} data-label={labelOf(k, p)}>
                <SchemaField path={[...path, i, k]} schema={p} bare label={`${labelOf(k, p)}, row ${i + 1}`} readOnly={f.disabled ? 'read only' : false} />
              </span>
            ))}
            <span role="cell" className="set-rows__del">
              <IconButton label={`Remove row ${i + 1}`} size="sm" disabled={f.disabled || rows.length <= min} title={rows.length <= min ? `At least ${min} must stay` : undefined} onClick={() => set(path, rows.filter((_r, j) => j !== i))}>
                <Trash2 size={15} />
              </IconButton>
            </span>
          </div>
        ))}
      </div>
      {rows.length === 0 && <p className="set-note">Nothing listed.</p>}
      {!f.disabled && <div><Button size="sm" icon={<Plus size={14} />} data-testid={`add-${pathKey(path)}`} onClick={() => set(path, [...rows, Object.fromEntries(cols.map(([k, p]) => [k, blank(p)]))])}>Add</Button></div>}
    </div>
  );
}

/** A list of fixed-length number tuples (GPU pairs): one row per tuple, one small input per position. */
function TuplesControl({ path, f }: { path: Path; f: Resolved }) {
  const { set } = useFormApi();
  const item = itemsOf(f.s) as SchemaNode;
  const width = item.prefixItems?.length ?? 2;
  const rows = Array.isArray(f.value) ? (f.value as unknown[]) : [];
  const name = typeof f.label === 'string' ? f.label : f.key;
  return (
    <div className="set-tuples" data-testid={f.testId}>
      {rows.length === 0 && <p className="set-note">None.</p>}
      {rows.map((_, i) => (
        <div className="set-tuples__row" key={i} role="group" aria-label={`${name} ${i + 1}`}>
          {Array.from({ length: width }, (_x, j) => (
            <SchemaField key={j} path={[...path, i, j]} schema={item.prefixItems?.[j]} bare label={`${name} ${i + 1}, position ${j + 1}`} readOnly={f.disabled ? 'read only' : false} />
          ))}
          <IconButton label={`Remove ${name} ${i + 1}`} size="sm" disabled={f.disabled} onClick={() => set(path, rows.filter((_r, j) => j !== i))}><Trash2 size={15} /></IconButton>
        </div>
      ))}
      {!f.disabled && <div><Button size="sm" icon={<Plus size={14} />} data-testid={`add-${pathKey(path)}`} onClick={() => set(path, [...rows, Array.from({ length: width }, () => 0)])}>Add</Button></div>}
    </div>
  );
}

/** A short line of what an object holds, for the closed state of its card ("image · GPU 2 · 22 GiB"). */
function summaryOf(value: unknown): string {
  if (!isObj(value)) return '';
  const bits: string[] = [];
  if (value['enabled'] === false) bits.push('off');
  for (const key of ['kind', 'gpu', 'home', 'eligible', 'vram_mb', 'threshold', 'for_s', 'priority']) {
    const v = value[key];
    if (v === undefined || v === null || (Array.isArray(v) && v.length === 0)) continue;
    const unit = unitOf(key);
    const shown = Array.isArray(v) ? v.join(', ') : typeof v === 'number' ? humanValue(v, unit) ?? `${v}${unit ? ` ${unit}` : ''}` : String(v);
    bits.push(key === 'kind' ? shown : `${labelOf(key).toLowerCase()} ${shown}`);
    if (bits.length >= 4) break;
  }
  return bits.join(' · ');
}

/** One object of a list or a record, as a card that opens: its fields are only mounted while it is open. */
function ObjectCard({ path, schema, title, summary, startOpen, disabled, removeLabel, removeWhy, onRemove, testId }: {
  path: Path; schema: SchemaNode; title: ReactNode; summary: string; startOpen: boolean; disabled: boolean; removeLabel: string; removeWhy?: string; onRemove: () => void; testId: string;
}) {
  const d = useFormApi();
  const [open, setOpen] = useState(startOpen);
  const key = pathKey(path);
  // A problem inside a closed card would be invisible: say so on the card, and open it.
  const broken = d.problemsUnder?.(path) ?? 0;
  useEffect(() => { if (broken > 0) setOpen(true); }, [broken]);
  const changed = d.mode === 'patch' && d.server !== undefined && !same(d.get(path), getAt(d.server, path));
  return (
    <div className={clsx('set-obj', open && 'set-obj--open')} data-testid={testId}>
      <div className="set-obj__head">
        <button type="button" className="set-obj__toggle" aria-expanded={open} aria-controls={`obj-${key}`} data-testid={`${testId}-toggle`} onClick={() => setOpen((v) => !v)}>
          <ChevronRight size={15} aria-hidden className="set-obj__chev" />
          <span className="set-obj__title mp-mono mp-truncate">{title}</span>
          {changed && <span className="set-changed" role="img" title="Changed, not saved yet" aria-label="Changed, not saved yet" />}
          {broken > 0 && <Badge size="sm" tone="danger">{broken} to fix</Badge>}
          {!open && summary && <span className="set-obj__sum mp-truncate">{summary}</span>}
        </button>
        <IconButton label={removeLabel} size="sm" disabled={disabled || !!removeWhy} title={removeWhy} onClick={onRemove}><Trash2 size={15} /></IconButton>
      </div>
      {open && <div className="set-obj__body" id={`obj-${key}`}><SchemaFields path={path} schema={schema} readOnly={disabled ? 'read only' : false} /></div>}
    </div>
  );
}

/** A list of objects too rich for a table row (nested lists or objects inside): one card per entry. */
function ListControl({ path, f }: { path: Path; f: Resolved }) {
  const { set } = useFormApi();
  const item = itemsOf(f.s) as SchemaNode;
  const rows = Array.isArray(f.value) ? (f.value as unknown[]) : [];
  const [fresh, setFresh] = useState(-1);
  const name = typeof f.label === 'string' ? f.label : f.key;
  return (
    <div className="set-objs" data-testid={f.testId}>
      {rows.length === 0 && <p className="set-note">Nothing listed.</p>}
      {rows.map((row, i) => (
        <ObjectCard
          key={i} path={[...path, i]} schema={item} title={isObj(row) && typeof row['id'] === 'string' && row['id'] ? row['id'] : `#${i + 1}`} summary={summaryOf(row)} startOpen={i === fresh} disabled={f.disabled}
          removeLabel={`Remove ${name} ${i + 1}`} onRemove={() => set(path, rows.filter((_r, j) => j !== i))} testId={`obj-${pathKey([...path, i])}`}
        />
      ))}
      {!f.disabled && <div><Button size="sm" icon={<Plus size={14} />} data-testid={`add-${pathKey(path)}`} onClick={() => { setFresh(rows.length); set(path, [...rows, blank(item)]); }}>Add</Button></div>}
    </div>
  );
}

/** A record of objects (pool models by id, alert rules by rule id): one card per key, and a box to add a key. */
function MapControl({ path, f }: { path: Path; f: Resolved }) {
  const d = useFormApi();
  const [fresh, setFresh] = useState('');
  const [opened, setOpened] = useState<string | null>(null);
  const valueSchema = f.s.additionalProperties as SchemaNode;
  const entries = isObj(f.value) ? Object.keys(f.value) : [];
  const name = typeof f.label === 'string' ? f.label : f.key;
  const add = () => {
    const k = fresh.trim();
    if (!k || entries.includes(k)) return;
    setOpened(k);
    d.set([...path, k], blank(valueSchema));
    setFresh('');
  };
  return (
    <div className="set-objs" data-testid={f.testId}>
      {entries.length === 0 && <p className="set-note">Nothing here yet.</p>}
      {entries.map((k) => (
        // A saved entry is removed by Save (the PATCH sends `null` for it); a new one just goes away.
        <ObjectCard
          key={k} path={[...path, k]} schema={valueSchema} title={k} summary={summaryOf(isObj(f.value) ? f.value[k] : undefined)} startOpen={k === opened} disabled={f.disabled}
          removeLabel={`Remove ${k}`}
          onRemove={() => d.set([...path, k], undefined)} testId={`obj-${pathKey([...path, k])}`}
        />
      ))}
      {!f.disabled && (
        <form className="set-addrow" onSubmit={(e) => { e.preventDefault(); add(); }}>
          <Input value={fresh} onChange={(e) => setFresh(e.target.value)} placeholder="New entry" aria-label={`New entry for ${name}`} data-testid={`newkey-${pathKey(path)}`} spellCheck={false} />
          <Button type="submit" size="sm" icon={<Plus size={14} />} disabled={!fresh.trim() || entries.includes(fresh.trim())}>Add</Button>
        </form>
      )}
    </div>
  );
}

/** A record (host name → profile, model → context window): one row per key. */
function RecordControl({ path, f }: { path: Path; f: Resolved }) {
  const d = useFormApi();
  const { set } = d;
  const [fresh, setFresh] = useState('');
  const valueSchema = f.s.additionalProperties as SchemaNode;
  const entries = isObj(f.value) ? Object.keys(f.value) : [];
  const add = () => {
    const k = fresh.trim();
    if (!k || entries.includes(k)) return;
    set([...path, k], blank(valueSchema));
    setFresh('');
  };
  return (
    <div className="set-record" data-testid={f.testId}>
      {entries.length === 0 && <p className="set-note">Nothing here yet.</p>}
      {entries.map((k) => (
        <div className="set-record__row" key={k}>
          <span className="set-record__key mp-mono mp-truncate" title={k}>{k}</span>
          <span className="set-record__arrow" aria-hidden>→</span>
          <SchemaField path={[...path, k]} schema={valueSchema} bare readOnly={f.disabled ? 'read only' : false} label={k} />
          <IconButton label={`Remove ${k}`} size="sm" disabled={f.disabled} onClick={() => set([...path, k], undefined)}>
            <Trash2 size={15} />
          </IconButton>
        </div>
      ))}
      {!f.disabled && (
        <form className="set-addrow" onSubmit={(e) => { e.preventDefault(); add(); }}>
          <Input value={fresh} onChange={(e) => setFresh(e.target.value)} placeholder="New entry" aria-label={`New entry for ${typeof f.label === 'string' ? f.label : f.key}`} data-testid={`newkey-${pathKey(path)}`} spellCheck={false} />
          <Button type="submit" size="sm" icon={<Plus size={14} />} disabled={!fresh.trim() || entries.includes(fresh.trim())}>Add</Button>
        </form>
      )}
    </div>
  );
}

/**
 * Raw JSON for a value the schema leaves open (any JSON object is valid there: extra request fields, a worker's own
 * load options). The text is parsed as you type. Nothing with a schema is edited this way.
 */
export function JsonEditor({ path, readOnly, label, rows = 12, omit }: { path: Path; readOnly?: string | false; label?: string; rows?: number; omit?: readonly string[] }) {
  const d = useFormApi();
  const key = `${pathKey(path)}#json`;
  const value = d.get(path);
  const shownValue = useMemo(() => {
    if (!omit || !isObj(value)) return value;
    return Object.fromEntries(Object.entries(value).filter(([k]) => !omit.includes(k)));
  }, [value, omit]);
  const canonical = useMemo(() => JSON.stringify(shownValue ?? {}, null, 2), [shownValue]);
  const [text, setText] = useState(canonical);
  const [error, setError] = useState<string | null>(null);
  const { setLocalProblem } = d;
  // Follow the draft when it changes from outside (a save, a discard, a curated field of the same section).
  useEffect(() => {
    setText((cur) => {
      try {
        return JSON.stringify(JSON.parse(cur)) === JSON.stringify(shownValue ?? {}) ? cur : canonical;
      } catch {
        return cur;
      }
    });
  }, [canonical, shownValue]);
  useEffect(() => () => setLocalProblem(key, null), [key, setLocalProblem]);
  const lines = Math.min(28, Math.max(rows > 6 ? 6 : rows, text.split('\n').length + 1));
  return (
    <div className="set-json">
      <Textarea
        className="mp-mono set-json__text" data-testid={`json-${pathKey(path)}`} aria-label={label ?? `${pathKey(path)} as JSON`} spellCheck={false} rows={lines} value={text} invalid={!!error}
        readOnly={!!readOnly} title={readOnly || undefined}
        onChange={(e) => {
          const t = e.target.value;
          setText(t);
          try {
            const parsed: unknown = JSON.parse(t);
            if (!isObj(parsed)) throw new Error('The top level must be an object: { … }');
            setError(null);
            setLocalProblem(key, null);
            if (omit && isObj(value)) {
              const keep = Object.fromEntries(Object.entries(value).filter(([k]) => omit.includes(k)));
              d.set(path, { ...parsed, ...keep });
            } else d.set(path, parsed);
          } catch (err) {
            const message = err instanceof Error ? err.message : 'Not valid JSON';
            setError(message);
            setLocalProblem(key, `is not valid JSON (${message})`);
          }
        }}
      />
      {error ? <p className="set-json__err" role="alert">{error}</p> : <p className="set-note">Free-form JSON: the server stores it as it is.</p>}
    </div>
  );
}

/* ---------------- the field ---------------- */

/** One setting at `path`, drawn from its schema. */
export function SchemaField({ path, ...o }: { path: Path } & FieldOptions) {
  const d = useFormApi();
  const f = useField(path, o);
  if (!f) return null;
  const kind = kindOf(f.s);
  const reason = o.readOnly || undefined;

  if (o.bare) {
    // No visible label in a table cell: the control is named by `label`, and its problem is said under it.
    const label = o.label ?? f.label;
    const named = { ...f, label, ariaLabel: typeof label === 'string' ? label : f.key };
    const errId = `${f.id}-msg`;
    return (
      <span title={reason} className="set-bare">
        <ScalarControl path={path} f={named} size="sm" />
        {f.error && <span className="set-bare__err" id={errId} role="alert" data-testid={`error-${pathKey(path)}`}>{f.error}</span>}
      </span>
    );
  }

  const changed = d.server !== undefined && d.mode === 'patch' && !same(f.value, f.base);
  const name = typeof f.label === 'string' ? f.label : labelOf(f.key, f.s);
  const restart = f.helpKey ? helpFor(f.helpKey)?.restart : undefined;
  const labelNode = <><SettingLabel path={f.helpPath} label={name}>{f.label}</SettingLabel>{changed && <span className="set-changed" role="img" title="Changed, not saved yet" aria-label="Changed, not saved yet" />}{restart && <SettingRestartBadge reason={restart} path={f.helpKey as string} />}</>;
  // A one-click reset of a whole list or record of objects would throw away a lot of work: those are edited entry by entry.
  const reset = kind === 'map' || kind === 'list' || kind === 'rows' ? null : <ResetAction path={path} s={f.s} value={f.value} disabled={f.disabled} />;
  const hint = hintOf(f.s, o.help, f.unit, f.value);

  if (kind === 'boolean') {
    const on = typeof f.value === 'boolean' ? f.value : f.s.default === true;
    return (
      <div className="set-field set-field--wide set-field--switch" data-testid={f.testId} data-help-key={f.helpKey ?? undefined} title={reason}>
        <Switch checked={on} disabled={f.disabled} onChange={(v) => d.set(path, v)} label={labelNode} description={hint} />
        {reset}
        {f.error && <p className="set-json__err" role="alert" data-testid={`error-${pathKey(path)}`}>{f.error}</p>}
      </div>
    );
  }
  if (kind === 'group') {
    return (
      <fieldset className="set-group set-field--wide" disabled={f.disabled} title={reason} data-help-key={f.helpKey ?? undefined}>
        <legend><SettingLabel path={f.helpPath} label={name}>{f.label}</SettingLabel></legend>
        {(f.s.description ?? o.help) && <p className="set-group__desc"><Described text={(f.s.description ?? o.help) as string} /></p>}
        {f.error && <p className="set-json__err" role="alert" data-testid={`error-${pathKey(path)}`}>{f.error}</p>}
        <SchemaFields path={path} schema={f.s} unit={f.unit} readOnly={o.readOnly} />
      </fieldset>
    );
  }
  const wide = kind === 'rows' || kind === 'record' || kind === 'json' || kind === 'strings' || kind === 'numbers' || kind === 'list' || kind === 'map' || kind === 'tuples';
  const body =
    kind === 'rows' ? <RowsControl path={path} f={f} />
    : kind === 'list' ? <ListControl path={path} f={f} />
    : kind === 'map' ? <MapControl path={path} f={f} />
    : kind === 'tuples' ? <TuplesControl path={path} f={f} />
    : kind === 'record' ? <RecordControl path={path} f={f} />
    : kind === 'json' ? <JsonEditor path={path} readOnly={o.readOnly} rows={6} />
    : kind === 'strings' ? (
      <span data-testid={f.testId} title={reason} className={clsx(f.disabled && 'set-disabled')}>
        <ChipInput value={Array.isArray(f.value) ? (f.value as string[]) : []} onChange={(v) => d.set(path, v)} aria-label={typeof f.label === 'string' ? f.label : f.key} placeholder="Type and press Enter" />
      </span>
    ) : kind === 'numbers' ? (
      <span data-testid={f.testId} title={reason} className={clsx(f.disabled && 'set-disabled')}>
        <ChipInput
          value={Array.isArray(f.value) ? (f.value as number[]).map(String) : []} onChange={(v) => d.set(path, v.map(Number))} validate={(v) => /^\d+$/.test(v)}
          aria-label={typeof f.label === 'string' ? f.label : f.key} placeholder="A number, then Enter"
        />
      </span>
    ) : <ScalarControl path={path} f={f} />;
  return (
    <Field className={clsx('set-field', wide && 'set-field--wide')} label={labelNode} htmlFor={f.id} hint={hint} error={f.error ? <span id={`${f.id}-msg`} data-testid={`error-${pathKey(path)}`}>{`${typeof f.label === 'string' ? f.label : 'This'} ${f.error}`}</span> : undefined} action={reset || undefined}>
      <span title={reason} className="set-field__control" data-help-key={f.helpKey ?? undefined}>{body}</span>
    </Field>
  );
}

export interface FieldsProps {
  path: Path;
  schema?: SchemaNode;
  /** Draw only these properties, in this order. */
  only?: readonly string[];
  omit?: readonly string[];
  /** Help for properties the schema does not describe, by property name. */
  help?: Record<string, string>;
  /** A unit the children inherit when their own name carries none (`max_wait_s` → interactive, standard, batch). */
  unit?: string;
  readOnly?: string | false;
}

/** Every property of the object at `path`, as a responsive grid of fields. */
export function SchemaFields({ path, schema, only, omit, help, unit, readOnly }: FieldsProps) {
  const d = useFormApi();
  const s = schema ?? schemaAt(d.schema, path);
  if (!s?.properties) return null;
  const named = (only ?? Object.keys(s.properties)).filter((k) => s.properties?.[k] && !omit?.includes(k));
  // Without an explicit order: simple fields first, then groups and lists, so the grid does not get holes.
  const rank = (k: string): number => (['group', 'rows', 'list', 'map', 'record', 'json', 'tuples'].includes(kindOf(s.properties?.[k] as SchemaNode)) ? 1 : 0);
  const keys = only ? named : [...named].sort((a, b) => rank(a) - rank(b));
  return (
    <div className="set-form">
      {keys.map((k) => (
        <SchemaField key={k} path={[...path, k]} schema={s.properties?.[k]} help={help?.[k]} unit={unitOf(k) ?? unit} readOnly={readOnly} />
      ))}
    </div>
  );
}

/**
 * The properties of the object at `path` that no card of the section names. The cards group the settings a section
 * has today; when the server's schema gains a field, it shows up here instead of being left out.
 */
export function useRestKeys(path: Path, used: readonly string[]): string[] {
  const d = useFormApi();
  const s = schemaAt(d.schema, path);
  return Object.keys(s?.properties ?? {}).filter((k) => !used.includes(k));
}

/** The badge beside one setting that is read once at start (`restart` in the help registry). */
export function SettingRestartBadge({ reason, path }: { reason: string; path: string }) {
  const { restartRequired } = useSettingsDraft();
  const pending = restartRequired.includes(path);
  return (
    <Tooltip content={pending ? `Saved, but the running server still uses the old value. ${reason}` : reason}>
      <span className="set-restart"><Badge size="sm" tone={pending ? 'warn' : 'neutral'} icon={<RotateCcw size={11} />} data-testid={`restart-badge-${path}`}>{pending ? 'Restart pending' : 'Restart'}</Badge></span>
    </Tooltip>
  );
}

/** The badge on a card whose settings only apply after a restart. */
export function RestartBadge({ section }: { section: string }) {
  const { restartSections, restartRequired } = useSettingsDraft();
  if (!restartSections.includes(section)) return null;
  const pending = restartRequired.includes(section);
  return (
    <Tooltip content={pending ? 'Saved, but the running server still uses the old values. Restart it to apply them.' : 'Changes here are saved at once but only take effect after the server restarts.'}>
      <span><Badge size="sm" tone={pending ? 'warn' : 'neutral'} icon={<RotateCcw size={11} />} data-testid={`restart-badge-${section}`}>{pending ? 'Restart pending' : 'Needs a restart'}</Badge></span>
    </Tooltip>
  );
}


/**
 * A schema form over a local object (a dialog that creates or replaces one thing, such as a model of the
 * registry). The same fields as the settings pages; the whole object is the result.
 */
export function LocalForm<T extends Record<string, unknown>>({ schema, value, onChange, original, onProblems, root, children }: {
  schema: SchemaNode;
  /** Where this object lives in the config (`['pool', 'models', 'image']`), so its fields find their help text. */
  root?: Path;
  value: T;
  onChange: (next: T) => void;
  /** The saved object being edited; leave out for a new one. */
  original?: T;
  onProblems?: (problems: Problem[]) => void;
  children: ReactNode;
}) {
  const [local, setLocal] = useState<Record<string, string>>({});
  const problems = useMemo(() => [...Object.entries(local).map(([path, message]) => ({ path, message })), ...validate(schema, value)], [schema, value, local]);
  useEffect(() => onProblems?.(problems), [problems, onProblems]);
  const api = useMemo<FormApi>(() => ({
    schema,
    server: original,
    mode: 'replace',
    get: (path) => getAt(value, path),
    set: (path, v) => {
      const next = clone(value);
      setAt(next, path, v);
      onChange(next);
    },
    problemAt: (path) => problems.find((p) => p.path === pathKey(path))?.message,
    problemsUnder: (path) => problems.filter((p) => p.path.startsWith(`${pathKey(path)}.`)).length,
    root,
    setLocalProblem: (key, message) => setLocal((cur) => {
      if (message === null) {
        if (!(key in cur)) return cur;
        const { [key]: _gone, ...rest } = cur;
        return rest;
      }
      return cur[key] === message ? cur : { ...cur, [key]: message };
    }),
  }), [schema, original, value, onChange, problems, root]);
  return <FormCtx.Provider value={api}>{children}</FormCtx.Provider>;
}
