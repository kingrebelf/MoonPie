import { useMemo, useState } from 'react';
import {
  Activity, ArrowRight, Copy, Download, KeyRound, MoreHorizontal, Pencil, Play, Plus, RefreshCw, Search, Settings, Shuffle, Trash2, Zap,
} from 'lucide-react';
import {
  AnimatedNumber, Avatar, Badge, Button, Callout, Card, Checkbox, ChipInput, CommandPalette, ConfirmDialog, DataTable, DescriptionList,
  Dialog, Divider, Drawer, EmptyQueue, EmptySearch, EmptyState, Field, IconButton, IconGpu, IconKey, IconMemory, IconQueue, IconTokens,
  Input, Kbd, KindBadge, Menu, Meter, Segmented, Select, Skeleton, Slider, Spinner, Stat, StatusPill, Switch, Tabs, Textarea, Ticker,
  Tooltip, formatMb, formatTokens, useToast, type ButtonProps, type Column, type Command, type ModelKind, type Tone,
} from '@moonpie/ui';
import { Row, SpecGrid, Specimen, Sub } from './kit';

const VARIANTS: NonNullable<ButtonProps['variant']>[] = ['primary', 'gold', 'default', 'outline', 'ghost', 'danger'];
const TONES: Tone[] = ['neutral', 'accent', 'gold', 'ok', 'info', 'warn', 'danger'];
const STATUS_GROUPS: { tone: string; words: string[] }[] = [
  { tone: 'ok', words: ['ok', 'healthy', 'online', 'ready', 'loaded', 'succeeded', 'done', 'active', 'enabled', 'live', 'home', 'verified'] },
  { tone: 'accent', words: ['running', 'busy', 'generating', 'working'] },
  { tone: 'info', words: ['borrowed', 'reading', 'downloading'] },
  { tone: 'gold', words: ['loading', 'starting', 'switching', 'queued', 'waiting', 'waiting_permission', 'draining', 'stopping', 'reconnecting'] },
  { tone: 'warn', words: ['degraded', 'throttled', 'warn', 'legacy', 'expiring'] },
  { tone: 'danger', words: ['failed', 'error', 'offline', 'down', 'expired', 'revoked', 'denied'] },
  { tone: 'neutral', words: ['idle', 'unloaded', 'off', 'disabled', 'cancelled', 'stopped', 'paused', 'external'] },
];

interface ModelRow {
  id: string;
  name: string;
  kind: ModelKind;
  status: string;
  vram: number;
  tokens: number;
  gpu: string;
}
const MODELS: ModelRow[] = [
  { id: 'qwen', name: 'qwen3.8-27b', kind: 'llm', status: 'busy', vram: 23900, tokens: 1_842_000, gpu: 'GPU 0, GPU 2' },
  { id: 'flux', name: 'FLUX.2 Klein', kind: 'image', status: 'ready', vram: 9800, tokens: 0, gpu: 'GPU 2' },
  { id: 'trellis', name: 'TRELLIS.2', kind: '3d', status: 'loading', vram: 15200, tokens: 0, gpu: 'GPU 1' },
  { id: 'moss', name: 'MOSS-SoundEffect', kind: 'sound', status: 'idle', vram: 5200, tokens: 0, gpu: 'GPU 3' },
  { id: 'wan', name: 'Wan 2.2', kind: 'video', status: 'unloaded', vram: 0, tokens: 0, gpu: 'None' },
  { id: 'unc', name: 'qwen3.8-27b-uncensored', kind: 'llm', status: 'failed', vram: 0, tokens: 96_400, gpu: 'GPU 3' },
];

function Forms() {
  const [name, setName] = useState('Desktop app');
  const [model, setModel] = useState('qwen3.8-27b');
  const [notes, setNotes] = useState('Used by the Electron app on the studio machine.');
  const [on, setOn] = useState(true);
  const [off, setOff] = useState(false);
  const [checks, setChecks] = useState({ chat: true, images: false });
  const [temp, setTemp] = useState(0.7);
  const [ctx, setCtx] = useState(32);
  const [prio, setPrio] = useState<'interactive' | 'standard' | 'batch'>('standard');
  const [view, setView] = useState<'grid' | 'list'>('grid');
  const [cidrs, setCidrs] = useState(['10.0.0.0/8', '192.168.1.0/24']);
  return (
    <SpecGrid min={320}>
      <Specimen name="Field · Input" note="sizes, prefix and suffix, invalid, disabled" layout="stack">
        <Field label="Key name" hint="Shown in usage reports." htmlFor="gal-in-1">
          <Input id="gal-in-1" value={name} onChange={(e) => setName(e.target.value)} placeholder="Desktop app" />
        </Field>
        <Field label="Search" optional htmlFor="gal-in-2" action={<a href="#gal-components" onClick={(e) => e.preventDefault()}>Clear</a>}>
          <Input id="gal-in-2" prefix={<Search size={15} aria-hidden />} suffix={<Kbd>/</Kbd>} placeholder="Find a model" />
        </Field>
        <Field label="Port" error="Ports must be between 7800 and 7899." htmlFor="gal-in-3">
          <Input id="gal-in-3" invalid defaultValue="99999" inputMode="numeric" />
        </Field>
        <div className="gal-sizes">
          <Input size="sm" placeholder="Small" aria-label="Small input" />
          <Input placeholder="Medium" aria-label="Medium input" />
          <Input size="lg" placeholder="Large" aria-label="Large input" />
        </div>
        <Input disabled value="Disabled input" aria-label="Disabled input" readOnly />
      </Specimen>

      <Specimen name="Select · Textarea · ChipInput" layout="stack">
        <Field label="Default model" htmlFor="gal-sel-1">
          <Select id="gal-sel-1" value={model} onChange={setModel} options={[{ value: 'qwen3.8-27b', label: 'qwen3.8-27b' }, { value: 'qwen3.8-27b-uncensored', label: 'qwen3.8-27b-uncensored' }, { value: 'wan', label: 'Wan 2.2 (not installed)', disabled: true }]} />
        </Field>
        <div className="gal-sizes">
          <Select size="sm" aria-label="Small select" value="1h" onChange={() => {}} options={['15m', '1h', '24h']} />
          <Select aria-label="Disabled select" disabled value="Locked" onChange={() => {}} options={['Locked']} />
        </div>
        <Field label="Notes" optional htmlFor="gal-ta-1">
          <Textarea id="gal-ta-1" rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
        <Field label="Allowed networks" hint="Enter or comma adds a chip. Backspace removes the last one.">
          <ChipInput value={cidrs} onChange={setCidrs} placeholder="10.0.0.0/8" aria-label="Allowed networks" suggestions={['127.0.0.1/32', '172.16.0.0/12']} />
        </Field>
      </Specimen>

      <Specimen name="Switch · Checkbox · Slider · Segmented" layout="stack">
        <Switch checked={on} onChange={setOn} label="Keep models warm" description="Skip unloading when the queue is empty." />
        <Switch checked={off} onChange={setOff} label="Allow borrowing" />
        <Switch checked disabled onChange={() => {}} label="Managed by policy" description="Disabled and on." />
        <Divider />
        <div className="mp-row mp-row--wrap gal-gap">
          <Checkbox checked={checks.chat} onChange={(v) => setChecks((c) => ({ ...c, chat: v }))} label="Chat" />
          <Checkbox checked={checks.images} onChange={(v) => setChecks((c) => ({ ...c, images: v }))} label="Images" />
          <Checkbox checked disabled onChange={() => {}} label="Monitor (always)" />
        </div>
        <Divider />
        <Slider label="Temperature" min={0} max={2} step={0.05} value={temp} onChange={setTemp} format={(v) => v.toFixed(2)} />
        <Slider label="Context window" min={4} max={128} step={4} value={ctx} onChange={setCtx} format={(v) => `${v}k tokens`} />
        <Slider label="Disabled" min={0} max={10} value={4} onChange={() => {}} disabled />
        <Divider />
        <Row label="md">
          <Segmented aria-label="Priority" value={prio} onChange={setPrio} options={[{ value: 'interactive', label: 'Interactive', icon: <Zap size={14} aria-hidden /> }, { value: 'standard', label: 'Standard' }, { value: 'batch', label: 'Batch' }]} />
        </Row>
        <Row label="sm">
          <Segmented size="sm" aria-label="Layout" value={view} onChange={setView} options={[{ value: 'grid', label: 'Grid' }, { value: 'list', label: 'List' }]} />
        </Row>
      </Specimen>
    </SpecGrid>
  );
}

function Overlays() {
  const toast = useToast();
  const [dialog, setDialog] = useState<null | 'dialog' | 'full' | 'confirm' | 'danger' | 'left' | 'right' | 'cmdk'>(null);
  const [nameDraft, setNameDraft] = useState('');
  const close = () => setDialog(null);
  const commands = useMemo<Command[]>(() => [
    { id: 'monitor', label: 'Open monitor', group: 'Go to', icon: <Activity size={16} />, hint: <Kbd>G M</Kbd>, run: () => toast.toast('Would open the monitor') },
    { id: 'keys', label: 'API keys', group: 'Go to', icon: <KeyRound size={16} />, keywords: 'tokens secrets', run: () => toast.toast('Would open API keys') },
    { id: 'settings', label: 'Settings', group: 'Go to', icon: <Settings size={16} />, run: () => toast.toast('Would open settings') },
    { id: 'new-key', label: 'Create an API key', group: 'Actions', icon: <Plus size={16} />, run: () => toast.ok('Key created', 'Only in this demo.') },
    { id: 'restart', label: 'Restart the language model', group: 'Actions', icon: <RefreshCw size={16} />, keywords: 'reload llm', run: () => toast.toast({ title: 'Restarting', description: 'About 40 seconds.', tone: 'warn' }) },
    { id: 'download', label: 'Download the desktop app', group: 'Actions', icon: <Download size={16} />, run: () => toast.toast('Would start a download') },
  ], [toast]);
  return (
    <SpecGrid min={320}>
      <Specimen name="Dialog · ConfirmDialog" note="focus is trapped, Escape closes, focus returns" layout="row">
        <Button onClick={() => setDialog('dialog')}>Open dialog</Button>
        <Button variant="outline" onClick={() => setDialog('full')}>Full screen</Button>
        <Button variant="primary" onClick={() => setDialog('confirm')}>Confirm</Button>
        <Button variant="danger" onClick={() => setDialog('danger')}>Confirm, danger</Button>
      </Specimen>
      <Specimen name="Drawer" note="side left and right" layout="row">
        <Button onClick={() => setDialog('left')}>Open left</Button>
        <Button onClick={() => setDialog('right')}>Open right</Button>
      </Specimen>
      <Specimen name="CommandPalette" note="fuzzy search, arrows, Enter" layout="row">
        <Button icon={<Search size={15} aria-hidden />} onClick={() => setDialog('cmdk')} iconRight={<Kbd>⌘K</Kbd>}>Search pages and actions</Button>
      </Specimen>
      <Specimen name="Menu" note="arrows, Home and End, Escape" layout="row">
        <Menu
          label="Model actions"
          align="start"
          trigger={<Button iconRight={<MoreHorizontal size={15} aria-hidden />}>Model actions</Button>}
          items={[
            { heading: 'qwen3.8-27b' },
            { id: 'load', label: 'Load now', icon: <Play size={15} />, hint: <Kbd>L</Kbd>, onSelect: () => toast.ok('Loading qwen3.8-27b') },
            { id: 'rename', label: 'Rename', icon: <Pencil size={15} />, onSelect: () => toast.toast('Rename selected') },
            { id: 'copy', label: 'Copy model id', icon: <Copy size={15} />, onSelect: () => toast.toast('Copied model id') },
            { id: 'locked', label: 'Change home GPU', icon: <IconGpu size={15} />, disabled: true, hint: 'Owner only' },
            { separator: true },
            { id: 'remove', label: 'Remove from disk', icon: <Trash2 size={15} />, danger: true, onSelect: () => toast.error('Removed', 'Only in this demo.') },
          ]}
        />
        <Menu
          label="More"
          trigger={<IconButton label="More actions" variant="default"><MoreHorizontal size={16} /></IconButton>}
          items={[{ id: 'a', label: 'Duplicate' }, { id: 'b', label: 'Archive' }]}
        />
      </Specimen>
      <Specimen name="Tooltip" note="hover or focus; Escape dismisses" layout="row">
        <Tooltip content="Shown above by default"><Button>Top</Button></Tooltip>
        <Tooltip content="Shown below the trigger" side="bottom"><Button>Bottom</Button></Tooltip>
        <Tooltip content={<span>Rich content: <b>142 tok/s</b> across two replicas</span>}><Badge tone="accent" tabIndex={0}>Focusable badge</Badge></Tooltip>
        <Tooltip content="No delay" delay={0}><IconButton label="Refresh" variant="default"><RefreshCw size={16} /></IconButton></Tooltip>
      </Specimen>
      <Specimen name="ToastProvider · useToast" note="one button per tone" layout="row">
        <Button onClick={() => toast.toast({ title: 'Heads up', description: 'TRELLIS.2 finished loading on GPU 1.' })}>Info</Button>
        <Button onClick={() => toast.ok('Saved', 'Pool settings are live.')}>Ok</Button>
        <Button onClick={() => toast.toast({ title: 'GPU 2 is running hot', description: '87 °C. Fans are at full speed.', tone: 'warn' })}>Warn</Button>
        <Button onClick={() => toast.error('Could not load the model', 'Out of memory on GPU 3.')}>Danger</Button>
        <Button variant="outline" onClick={() => toast.toast({ title: 'Key revoked', tone: 'ok', duration: 0, action: { label: 'Undo', onClick: () => toast.ok('Restored') } })}>With action, sticky</Button>
      </Specimen>

      <Dialog open={dialog === 'dialog'} onClose={close} title="Rename this key" description="The name shows up in usage reports and the audit log." width={460}
        footer={<><Button variant="ghost" onClick={close}>Cancel</Button><Button variant="primary" onClick={() => { close(); toast.ok('Renamed'); }}>Save name</Button></>}>
        <Field label="Key name" htmlFor="gal-dlg-name">
          <Input id="gal-dlg-name" data-autofocus value={nameDraft} onChange={(e) => setNameDraft(e.target.value)} placeholder="Desktop app" />
        </Field>
      </Dialog>
      <Dialog open={dialog === 'full'} onClose={close} title="Expanded panel" description="The full variant fills the viewport; charts use it for their expand button." full>
        <EmptyState illustration={<EmptySearch />} title="Room for a big chart" description="Press Escape or the close button to go back." action={<Button onClick={close}>Close</Button>} />
      </Dialog>
      <ConfirmDialog open={dialog === 'confirm'} onClose={close} title="Restart the language model?" description="Running requests finish first. Loading takes about 40 seconds." confirmLabel="Restart"
        onConfirm={() => new Promise<void>((r) => window.setTimeout(() => { toast.ok('Restarted'); r(); }, 900))} />
      <ConfirmDialog open={dialog === 'danger'} danger onClose={close} title="Revoke this key?" description="Apps using it stop working straight away. This cannot be undone." confirmLabel="Revoke key"
        onConfirm={() => { toast.error('Key revoked', 'Only in this demo.'); }} />
      <Drawer open={dialog === 'left'} onClose={close} side="left" title="Filters" footer={<Button variant="primary" block onClick={close}>Apply filters</Button>}>
        <div className="mp-col">
          <Checkbox checked onChange={() => {}} label="Language models" />
          <Checkbox checked={false} onChange={() => {}} label="Image and video" />
          <Checkbox checked={false} onChange={() => {}} label="Sound and voice" />
        </div>
      </Drawer>
      <Drawer open={dialog === 'right'} onClose={close} title="Job a3d_9f2c" width={420}
        footer={<><Button variant="ghost" onClick={close}>Close</Button><Button variant="danger" onClick={close}>Cancel job</Button></>}>
        <DescriptionList items={[['Model', 'TRELLIS.2'], ['State', <StatusPill key="s" status="running" />], ['Queued', '14 seconds'], ['GPU', 'GPU 1'], ['Requested by', <span key="k" className="mp-mono">key-desktop</span>]]} />
      </Drawer>
      <CommandPalette open={dialog === 'cmdk'} onClose={close} commands={commands} />
    </SpecGrid>
  );
}

function DataDisplays() {
  const [tab, setTab] = useState<'overview' | 'queue' | 'history' | 'settings'>('overview');
  const [n, setN] = useState(184_203);
  const [rate, setRate] = useState(142.4);
  const [empty, setEmpty] = useState(false);
  const columns = useMemo<Column<ModelRow>[]>(() => [
    { id: 'name', header: 'Model', sort: (r) => r.name.toLowerCase(), cell: (r) => (
      <span className="mp-row"><KindBadge kind={r.kind} size={24} title="" /><span className="mp-truncate" style={{ fontWeight: 600 }}>{r.name}</span></span>
    ) },
    { id: 'status', header: 'State', sort: (r) => r.status, cell: (r) => <StatusPill status={r.status} size="sm" /> },
    { id: 'gpu', header: 'Where', cell: (r) => <span className="mp-muted">{r.gpu}</span>, hideBelow: 900 },
    { id: 'vram', header: 'VRAM', align: 'right', sort: (r) => r.vram, cell: (r) => (r.vram ? formatMb(r.vram) : '–') },
    { id: 'tokens', header: 'Tokens today', align: 'right', sort: (r) => r.tokens, cell: (r) => (r.tokens ? formatTokens(r.tokens) : '–'), hideBelow: 640 },
  ], []);
  return (
    <SpecGrid min={320}>
      <Specimen name="Tabs" note="arrow keys, Home and End; counts and icons" span={2} layout="stack">
        <Tabs aria-label="Demo tabs" value={tab} onChange={setTab} tabs={[
          { id: 'overview', label: 'Overview', icon: <Activity size={15} aria-hidden /> },
          { id: 'queue', label: 'Queue', count: 7 },
          { id: 'history', label: 'History', count: 128 },
          { id: 'settings', label: 'Settings', icon: <Settings size={15} aria-hidden /> },
        ]} />
        <p className="mp-dim" role="tabpanel">
          {tab === 'overview' ? 'The ink bar slides between tabs with a spring.' : tab === 'queue' ? 'Seven jobs are waiting.' : tab === 'history' ? 'One hundred and twenty-eight finished today.' : 'Nothing to configure in a demo.'}
        </p>
      </Specimen>
      <Specimen name="AnimatedNumber · Ticker" layout="stack"
        actions={<Button size="sm" variant="ghost" icon={<Shuffle size={13} aria-hidden />} onClick={() => { setN(Math.round(50_000 + Math.random() * 900_000)); setRate(20 + Math.random() * 260); }}>Randomise</Button>}>
        <div className="gal-numbers">
          <div>
            <span className="mp-eyebrow">Ticker</span>
            <Ticker value={n} className="gal-ticker" />
            <span className="mp-muted">tokens today</span>
          </div>
          <div>
            <span className="mp-eyebrow">AnimatedNumber</span>
            <span className="gal-bignum"><AnimatedNumber value={rate} format={(v) => v.toFixed(1)} /> <small>tok/s</small></span>
            <span className="mp-muted"><AnimatedNumber value={n} /> total · <AnimatedNumber value={rate / 300} format={(v) => `${Math.round(v * 100)}%`} duration={900} /> of peak</span>
          </div>
        </div>
      </Specimen>
      <Specimen name="DataTable" note="sortable headers · hideBelow · row click · empty state" span="full" layout="flush"
        actions={<Switch checked={empty} onChange={setEmpty} label="Show empty" />}>
        <DataTable
          caption="Installed models"
          columns={columns}
          rows={empty ? [] : MODELS}
          rowKey={(r) => r.id}
          initialSort={{ id: 'vram', dir: 'desc' }}
          onRowClick={() => {}}
          empty={<EmptyState compact illustration={<EmptyQueue />} artWidth={150} title="No models installed" description="Models you add in Settings show up here." />}
        />
      </Specimen>
      <Specimen name="DataTable" note="dense" span={2} layout="flush">
        <DataTable dense columns={columns.filter((c) => c.id !== 'gpu')} rows={MODELS.slice(0, 4)} rowKey={(r) => r.id} maxHeight={220} />
      </Specimen>
      <Specimen name="DescriptionList" layout="stack">
        <DescriptionList items={[
          ['Version', <span key="v" className="mp-mono">0.2.0</span>],
          ['Uptime', '3 days 4 hours'],
          ['Listener', <span key="l" className="mp-mono">127.0.0.1:7800</span>],
          ['Tunnel', <StatusPill key="t" status="online" size="sm" />],
          ['Data folder', <span key="d" className="mp-mono mp-truncate">/var/lib/moonpie</span>],
        ]} />
      </Specimen>
    </SpecGrid>
  );
}

export function ComponentsSection() {
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState(0.62);
  return (
    <>
      <Sub title="Actions" />
      <SpecGrid min={320}>
        <Specimen name="Button" note="variant × size" span={2} layout="stack">
          <div className="gal-btn-matrix" role="table" aria-label="Button variants by size">
            <div role="row" className="gal-btn-matrix__head"><span role="columnheader"><span className="mp-sr-only">Variant</span></span><span role="columnheader">sm</span><span role="columnheader">md</span><span role="columnheader">lg</span></div>
            {VARIANTS.map((v) => (
              <div role="row" key={v}>
                <code role="rowheader">{v}</code>
                <span role="cell"><Button variant={v} size="sm">Save</Button></span>
                <span role="cell"><Button variant={v}>Save key</Button></span>
                <span role="cell"><Button variant={v} size="lg">Save key</Button></span>
              </div>
            ))}
          </div>
        </Specimen>
        <Specimen name="Button" note="states and icons" layout="stack">
          <Row label="icon"><Button variant="primary" icon={<Plus size={16} aria-hidden />}>New key</Button><Button iconRight={<ArrowRight size={16} aria-hidden />}>Continue</Button></Row>
          <Row label="loading"><Button variant="primary" loading>Saving</Button><Button loading>Loading</Button>
            <Button variant="gold" loading={loading} onClick={() => { setLoading(true); window.setTimeout(() => setLoading(false), 1600); }}>Press me</Button></Row>
          <Row label="disabled"><Button variant="primary" disabled>Primary</Button><Button disabled>Default</Button><Button variant="danger" disabled>Danger</Button></Row>
          <Row label="active"><Button active>Default</Button><Button variant="ghost" active>Ghost</Button><Button variant="outline" active>Outline</Button></Row>
          <Row label="block"><Button variant="primary" block icon={<Download size={16} aria-hidden />}>Download for Linux</Button></Row>
        </Specimen>
        <Specimen name="IconButton" note="label is the accessible name and tooltip" layout="stack">
          <Row label="ghost"><IconButton label="Refresh" size="sm"><RefreshCw size={14} /></IconButton><IconButton label="Refresh"><RefreshCw size={16} /></IconButton><IconButton label="Refresh" size="lg"><RefreshCw size={18} /></IconButton></Row>
          <Row label="variants"><IconButton label="Add" variant="primary"><Plus size={16} /></IconButton><IconButton label="Settings" variant="default"><Settings size={16} /></IconButton><IconButton label="Copy" variant="outline"><Copy size={16} /></IconButton><IconButton label="Delete" variant="danger"><Trash2 size={16} /></IconButton></Row>
          <Row label="states"><IconButton label="Loading" loading><RefreshCw size={16} /></IconButton><IconButton label="Disabled" disabled><Settings size={16} /></IconButton><IconButton label="Active" active><Settings size={16} /></IconButton></Row>
        </Specimen>
        <Specimen name="Kbd · Divider · Spinner · Avatar" layout="stack">
          <Row label="Kbd"><Kbd>⌘</Kbd><Kbd>K</Kbd><span className="mp-muted">then</span><Kbd>Enter</Kbd><Kbd>Esc</Kbd><Kbd>Shift</Kbd></Row>
          <Divider />
          <Row label="Spinner"><Spinner size={14} /><Spinner /><Spinner size={28} /><span className="mp-muted">Loading models…</span></Row>
          <Row label="Avatar"><Avatar name="Ada Lovelace" size={24} /><Avatar name="Grace Hopper" /><Avatar name="Linus" size={44} /><Avatar name="Moon Pie Owner" size={56} /></Row>
        </Specimen>
      </SpecGrid>

      <Sub title="Forms" />
      <Forms />

      <Sub title="Status and feedback" />
      <SpecGrid min={320}>
        <Specimen name="Badge" note="tone × solid, outline, dot, small" span={2} layout="stack">
          <Row label="solid">{TONES.map((t) => <Badge key={t} tone={t}>{t}</Badge>)}</Row>
          <Row label="outline">{TONES.map((t) => <Badge key={t} tone={t} outline>{t}</Badge>)}</Row>
          <Row label="dot">{TONES.map((t) => <Badge key={t} tone={t} dot pulse={t === 'accent' || t === 'gold'}>{t}</Badge>)}</Row>
          <Row label="sm">{TONES.map((t) => <Badge key={t} tone={t} size="sm">{t}</Badge>)}</Row>
          <Row label="icon"><Badge tone="gold" icon={<Zap size={12} aria-hidden />}>Interactive</Badge><Badge tone="info" icon={<IconGpu size={13} />}>GPU 2</Badge><Badge tone="ok" icon={<IconKey size={13} />}>3 keys</Badge></Row>
        </Specimen>
        <Specimen name="Meter" note="determinate, indeterminate, colours" layout="stack"
          actions={<Button size="sm" variant="ghost" icon={<Shuffle size={13} aria-hidden />} onClick={() => setProgress(Math.random())}>Randomise</Button>}>
          <Meter value={progress} label="Download progress" />
          <Meter value={progress * 0.6} size="lg" label="VRAM" color="var(--mp-series-3)" />
          <Meter value={0.93} size="lg" label="Disk" color="var(--mp-danger)" />
          <Meter value={0.4} color="var(--mp-gold)" label="Warm-up" />
          <Meter label="Loading model" />
          <Meter size="lg" label="Working" />
        </Specimen>
        <Specimen name="StatusPill" note="every known status word; the tone comes from statusTone()" span="full" layout="stack">
          {STATUS_GROUPS.map((g) => (
            <Row key={g.tone} label={g.tone}>{g.words.map((w) => <StatusPill key={w} status={w} />)}</Row>
          ))}
          <Row label="custom"><StatusPill status="running" label="3 of 4 slots" /><StatusPill status="unknown_word" /><StatusPill status="ready" tone="gold" label="Ready, overridden tone" /><StatusPill status="live" size="sm" /></Row>
        </Specimen>
        <Specimen name="Callout" note="all tones" span={2} layout="stack">
          <Callout title="Heads up">The language model reloads when you change its context window.</Callout>
          <Callout tone="ok" title="Tunnel is healthy">Remote access has been up for 3 days.</Callout>
          <Callout tone="warn" title="GPU 2 is throttling" action={<Button size="sm">Open monitor</Button>}>It hit 87 °C. Jobs still run, a little slower.</Callout>
          <Callout tone="danger" title="Could not reach the update server">Check the network and try again.</Callout>
          <Callout tone="accent">An accent callout without a title, for tips and onboarding.</Callout>
        </Specimen>
        <Specimen name="Skeleton" note="loading placeholders" layout="stack">
          <div className="mp-row"><Skeleton width={40} height={40} radius={12} /><div className="mp-col mp-grow" style={{ gap: 6 }}><Skeleton width="60%" /><Skeleton width="35%" height={10} /></div></div>
          <Skeleton height={84} radius={12} />
          <Skeleton /><Skeleton width="80%" /><Skeleton width="45%" />
        </Specimen>
      </SpecGrid>

      <Sub title="Containers" />
      <SpecGrid min={300}>
        <Specimen name="Card" note='variant="glass" (default)' layout="flush" stage="sky">
          <div className="gal-cardwrap"><Card pad><b>Glass</b><p className="mp-dim">Translucent over the night sky. The default for dashboard panels.</p></Card></div>
        </Specimen>
        <Specimen name="Card" note='variant="flat"' layout="flush" stage="sky">
          <div className="gal-cardwrap"><Card pad variant="flat"><b>Flat</b><p className="mp-dim">Opaque surface for dense content and long forms.</p></Card></div>
        </Specimen>
        <Specimen name="Card" note='variant="inset"' layout="flush" stage="sky">
          <div className="gal-cardwrap"><Card pad variant="inset"><b>Inset</b><p className="mp-dim">A sunken well inside another card: code, logs, previews.</p></Card></div>
        </Specimen>
        <Specimen name="Card" note="title, subtitle, icon, actions, footer" layout="flush" stage="sky">
          <div className="gal-cardwrap">
            <Card title="GPU pool" subtitle="Four cards, all warm" icon={<IconGpu size={18} />} actions={<IconButton label="Pool actions" size="sm"><MoreHorizontal size={16} /></IconButton>}
              footer={<><span className="mp-muted mp-grow">Updated just now</span><Button size="sm" variant="ghost" iconRight={<ArrowRight size={14} aria-hidden />}>Details</Button></>}>
              <Meter value={0.68} size="lg" label="Pool load" />
            </Card>
          </div>
        </Specimen>
        <Specimen name="Card" note="interactive: hover lift, focus ring" layout="flush" stage="sky">
          <div className="gal-cardwrap">
            <Card pad interactive tabIndex={0} role="button"><div className="mp-row"><KindBadge kind="image" size={36} /><div><b>Image studio</b><p className="mp-dim">Hover or focus me.</p></div></div></Card>
          </div>
        </Specimen>
        <Specimen name="Card" note="glow: selected or live" layout="flush" stage="sky">
          <div className="gal-cardwrap">
            <Card pad glow><div className="mp-row"><IconQueue size={28} /><div><b>Live queue</b><p className="mp-dim">Glow marks the one that matters now.</p></div></div></Card>
          </div>
        </Specimen>
        <Specimen name="Stat" note="label, value, unit, sub, icon" span="full" layout="flush">
          <div className="gal-stats">
            <Stat label="Throughput" icon={<IconTokens size={15} />} value="142" unit="tok/s" sub="Two replicas" />
            <Stat label="Queue" icon={<IconQueue size={15} />} value="7" sub="Oldest 14 s" />
            <Stat label="VRAM in use" icon={<IconMemory size={15} />} value="87.6" unit="GiB" sub="of 128 GiB" />
            <Stat label="Keys" icon={<IconKey size={15} />} value="12" sub="3 used today" />
          </div>
        </Specimen>
        <Specimen name="EmptyState" note="illustration, title, description, action" span={2} layout="center">
          <EmptyState illustration={<EmptyQueue />} title="The queue is empty" description="Nothing is waiting for a GPU. New jobs land here the moment they arrive." action={<Button variant="primary" icon={<Plus size={16} aria-hidden />}>Start a job</Button>} />
        </Specimen>
        <Specimen name="EmptyState" note="compact" layout="center">
          <EmptyState compact illustration={<EmptySearch />} artWidth={140} title="No matches" description="Try a shorter search." action={<Button size="sm">Clear search</Button>} />
        </Specimen>
      </SpecGrid>

      <Sub title="Data" />
      <DataDisplays />

      <Sub title="Overlays" note="Each one opens for real" />
      <Overlays />
    </>
  );
}
