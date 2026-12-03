import { useEffect, useMemo, useState } from 'react';
import { Blend, Copy, ListMusic, Mic, MoreHorizontal, Pause, Pencil, Play, Trash2 } from 'lucide-react';
import { Badge, Button, EmptyState, IconButton, Input, Menu, Select, Spinner, Tabs, Tooltip, tabPanelProps } from '@moonpie/ui';
import type { BuiltinVoice, VoiceEngine, VoiceLibraryEntry } from '@moonpie/shared';
import { api } from '../../../api';
import type { VoiceKind, VoicePick } from '@moonpie/ui/studio';
import type { Preview } from './preview';
import { profileMeta } from './profile-model';

type Tab = 'builtin' | 'clone' | 'blend';

export interface VoicePickerProps {
  /** The engine in use: blends only on Kokoro, built-ins hidden when it speaks only with clones. */
  engine?: VoiceEngine;
  cloneOnly?: boolean;
  engineLabel?: string;
  builtins: BuiltinVoice[];
  library: VoiceLibraryEntry[];
  languages: Record<string, string>;
  value: VoicePick;
  onChange: (pick: VoicePick) => void;
  preview: Preview;
  loading: boolean;
  onClone: () => void;
  /** Open a voice's profile (recordings, range, voice model), or start a new one (no entry). */
  onProfile?: (entry?: VoiceLibraryEntry) => void;
  onBlend: () => void;
  /** Why making a clone or a blend is not offered now (incognito), or null. */
  locked?: string | null;
  onEdit: (entry: VoiceLibraryEntry) => void;
  onDelete: (entry: VoiceLibraryEntry) => void;
}

function PlayButton({ id, url, preview, name }: { id: string; url: string; preview: Preview; name: string }) {
  const on = preview.playing === id;
  const busy = preview.loading === id;
  const failed = preview.error?.id === id ? preview.error.text : null;
  return (
    <Tooltip content={failed ?? (on ? 'Stop' : 'Play a sample')}>
      <IconButton size="sm" variant="ghost" label={`${on ? 'Stop' : 'Play'} a sample of ${name}`} data-testid="voice-sample-play" className={failed ? 'vs-play is-failed' : 'vs-play'} onClick={() => void preview.play(id, url)}>
        {busy ? <Spinner size={14} /> : on ? <Pause size={15} /> : <Play size={15} />}
      </IconButton>
    </Tooltip>
  );
}

export function VoicePicker({ engine = 'kokoro', cloneOnly = false, engineLabel = '', builtins, library, languages, value, onChange, preview, loading, onClone, onProfile, onBlend, onEdit, onDelete, locked = null }: VoicePickerProps) {
  const [tab, setTab] = useState<Tab>(value.kind);
  // An engine that speaks only with clones shows only My voices; blends are Kokoro's.
  const tabsShown: Tab[] = cloneOnly ? ['clone'] : engine === 'kokoro' ? ['builtin', 'clone', 'blend'] : ['builtin', 'clone'];
  useEffect(() => {
    if (!tabsShown.includes(tab)) setTab(tabsShown.includes(value.kind) ? value.kind : (tabsShown[0] as Tab));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cloneOnly, engine]);
  const [lang, setLang] = useState('all');
  const [q, setQ] = useState('');
  const clones = library.filter((v) => v.type === 'clone');
  const blends = library.filter((v) => v.type === 'blend');
  const visible = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return builtins.filter((v) => !v.alias_of && (lang === 'all' || v.id[0] === lang) && (!needle || `${v.id} ${v.name ?? ''} ${v.language ?? ''} ${v.gender ?? ''}`.toLowerCase().includes(needle)));
  }, [builtins, lang, q]);
  const langOptions = [{ value: 'all', label: 'All languages' }, ...Object.entries(languages).filter(([k]) => builtins.some((v) => v.id[0] === k)).map(([value, label]) => ({ value, label }))];

  const row = (kind: VoiceKind, id: string, name: string, meta: string, url: string, entry?: VoiceLibraryEntry) => {
    const on = value.kind === kind && value.id === id;
    return (
      <li key={id} className={`vs-voice${on ? ' is-on' : ''}`}>
        <button type="button" className="vs-voice__pick" aria-pressed={on} data-testid="voice-option" data-voice-id={id} onClick={() => onChange({ kind, id, label: name })}>
          <span className="vs-voice__name mp-truncate">{name}</span>
          <span className="vs-voice__meta mp-truncate">{meta}</span>
        </button>
        <PlayButton id={id} url={url} preview={preview} name={name} />
        {entry && (
          <Menu
            label={`Actions for ${name}`}
            trigger={<IconButton size="sm" variant="ghost" label={`Actions for ${name}`}><MoreHorizontal size={15} /></IconButton>}
            items={[
              ...(entry.type === 'clone' && onProfile ? [{ id: 'profile', label: 'Recordings, range and voice model', icon: <ListMusic size={14} />, onSelect: () => onProfile(entry) }] : []),
              { id: 'edit', label: 'Rename or edit', icon: <Pencil size={14} />, onSelect: () => onEdit(entry) },
              { id: 'delete', label: 'Delete', icon: <Trash2 size={14} />, danger: true, onSelect: () => onDelete(entry) },
            ]}
          />
        )}
      </li>
    );
  };

  return (
    <div className="vs-picker">
      <Tabs<Tab>
        id="vs-voices"
        aria-label="Voices"
        value={tab}
        onChange={setTab}
        tabs={([
          { id: 'builtin', label: 'Built-in', count: visible.length },
          { id: 'clone', label: 'My voices', count: clones.length },
          { id: 'blend', label: 'Blends', count: blends.length },
        ] as const).filter((t) => tabsShown.includes(t.id))}
      />
      {cloneOnly && <p className="vs-note vs-note--muted" data-testid="voice-clone-only">{engineLabel || 'This engine'} speaks only with a cloned voice: it has no voices of its own.</p>}
      {!cloneOnly && engine !== 'kokoro' && <p className="vs-note vs-note--muted">Blends are Kokoro voices; switch the engine to Kokoro to use them.</p>}
      <div {...tabPanelProps('vs-voices', tab)} className="vs-picker__panel">
        {loading && !builtins.length ? (
          <div className="vs-picker__empty"><Spinner size={18} /> Loading voices…</div>
        ) : tab === 'builtin' ? (
          <>
            <div className="vs-picker__filters">
              <Select value={lang} onChange={setLang} options={langOptions} aria-label="Language" size="sm" />
              <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search" aria-label="Search voices" />
            </div>
            <ul className="vs-voices" aria-label="Built-in voices">
              {visible.map((v) => row('builtin', v.id, v.name ?? v.id, [v.language, v.gender, v.id].filter(Boolean).join(' · '), api.studio.voices.urls.preview(v.id)))}
              {!visible.length && <li className="vs-picker__empty">No voice matches.</li>}
            </ul>
          </>
        ) : tab === 'clone' ? (
          <>
            {clones.length ? (
              <ul className="vs-voices" aria-label="My voices">
                {clones.map((v) => row('clone', v.id, v.name, [profileMeta(v) ?? (v.seconds ? `${v.seconds.toFixed(1)} s sample` : null), v.language || null, v.owner === 'shared' ? 'shared' : null, ...v.tags].filter(Boolean).join(' · '), v.preview_url || api.studio.voices.urls.sample(v.id), v.owner === 'shared' ? undefined : v))}
              </ul>
            ) : (
              <EmptyState compact title="No cloned voices yet" description="Upload 10 to 20 seconds of clear speech, or record it here, and speak any text in that voice. Voices made for the avatar show up here too." />
            )}
            <div className="vs-row-buttons">
              <Button variant="outline" size="sm" icon={<Mic size={15} />} onClick={onClone} disabled={!!locked} title={locked ?? undefined} data-testid="voice-clone-open">Clone a voice</Button>
              {onProfile && <Button variant="outline" size="sm" icon={<ListMusic size={15} />} onClick={() => onProfile()} disabled={!!locked} title={locked ?? 'Several recordings, speech and singing, checked one by one'} data-testid="voice-profile-open">New voice profile</Button>}
            </div>
            {locked && <p className="st-incognito-locked" data-testid="voice-clone-locked">{locked}</p>}
          </>
        ) : (
          <>
            {blends.length ? (
              <ul className="vs-voices" aria-label="Blends">
                {blends.map((v) => row('blend', v.id, v.name, (v.mix ?? []).map((m) => `${m.voice} ${Math.round(m.weight * 100)}%`).join(' + '), v.preview_url || api.studio.voices.urls.preview(v.id), v.owner === 'shared' ? undefined : v))}
              </ul>
            ) : (
              <EmptyState compact title="No blends yet" description="Mix two or three built-in voices by weight into a new one." />
            )}
            <Button variant="outline" size="sm" block icon={<Blend size={15} />} onClick={onBlend} disabled={!!locked} title={locked ?? undefined} data-testid="voice-blend-open">Blend voices</Button>
            {locked && <p className="st-incognito-locked">{locked}</p>}
          </>
        )}
      </div>
      <p className="vs-picker__current" aria-live="polite">
        <Badge size="sm" tone="neutral" icon={value.kind === 'clone' ? <Copy size={11} /> : value.kind === 'blend' ? <Blend size={11} /> : undefined}>{value.kind === 'builtin' ? 'Built-in' : value.kind === 'clone' ? 'Clone' : 'Blend'}</Badge>
        <span className="mp-truncate">Speaking as <b>{value.label}</b></span>
      </p>
    </div>
  );
}
