/**
 * Mass actions on many results at once (docs/LIBRARY.md), shared by every Studio gallery and the Library page:
 * the tick mark each tile shows in selection mode, the toggle that starts selection mode, and the floating bar with
 * the quick picks (all, failed, older than) and the actions (favourite, tag, add to a collection, download as a zip,
 * delete).
 */
import { useMemo, useState, type MouseEvent, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertTriangle, Bookmark, Box, Camera, CheckCheck, CheckCircle2, Circle, CircleSlash, Clock, FileArchive, Film, Folder, FolderMinus, FolderPlus, Heart, Image as ImageIcon,
  ListChecks, Mic, Music2, Palette, Plus, Sparkles, Star, StarOff, Tag, Trash2, X,
} from 'lucide-react';
import {
  Badge, Button, ChipInput, ConfirmDialog, Dialog, Field, IconButton, Input, KindIcon, Menu, Switch, Tooltip, formatBytes, kindMeta, useToast,
} from '@moonpie/ui';
import type { MenuEntry } from '@moonpie/ui';
import { api, invalidateQueries, useQuery } from '../../api';
import type { Collection, CollectionColor, CollectionIcon, JobKind, JobView } from '../../api';
import { BULK_MAX, COLLECTION_COLORS, COLLECTION_ICONS } from '../../api';
import { errorText, saveBlob } from '../studio/util';
import { OLDER_THAN_CHOICES, failedOf, invert, olderThan, useSelectionContext, type Selection } from './selection';
import './library.css';

type Item = JobView & { tags?: string[]; collections?: string[] };

/** The colours of collections: the fixed kind hues of @moonpie/ui, the same in light and dark (they sit on a tinted tile). */
export const COLLECTION_HEX: Record<CollectionColor, string> = {
  violet: kindMeta.avatar.color, blue: kindMeta.voice.color, teal: kindMeta.sound.color, green: kindMeta.decisions.color,
  amber: kindMeta['3d'].color, orange: kindMeta.video.color, rose: kindMeta.music.color, slate: kindMeta.external.color,
};
const ICONS: Record<CollectionIcon, typeof Folder> = {
  folder: Folder, star: Star, heart: Heart, sparkles: Sparkles, image: ImageIcon, music: Music2, box: Box, film: Film, mic: Mic, palette: Palette, camera: Camera, bookmark: Bookmark,
};

/** A collection's icon on a tile of its colour. */
export function CollectionGlyph({ color, icon, size = 28 }: { color: CollectionColor; icon: CollectionIcon; size?: number }) {
  const Icon = ICONS[icon] ?? Folder;
  return (
    <span className="lib-glyph" style={{ ['--lib-c' as string]: COLLECTION_HEX[color] ?? COLLECTION_HEX.violet, width: size, height: size }} aria-hidden>
      <Icon size={Math.round(size * 0.56)} />
    </span>
  );
}

/** The tick each tile shows while selection mode is on; it covers the tile so a click picks it (shift-click: a run). */
export function SelectMark({ id, title }: { id: string; title: string }) {
  const sel = useSelectionContext();
  if (!sel?.on) return null;
  const on = sel.selected.has(id);
  const click = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    sel.toggle(id, e.shiftKey);
  };
  return (
    <button type="button" data-testid="select-mark" className={`lib-mark${on ? ' is-on' : ''}`} aria-pressed={on} aria-label={on ? `Unselect ${title}` : `Select ${title}`} onClick={click}>
      <span className="lib-mark__tick" aria-hidden>{on ? <CheckCircle2 size={22} /> : <Circle size={22} />}</span>
    </button>
  );
}

/** "Select" in a toolbar: turns selection mode on and off. */
export function SelectToggle({ selection, disabled }: { selection: Selection; disabled?: boolean }) {
  return (
    <Tooltip content={selection.on ? 'Leave selection mode (Esc)' : 'Pick many results to delete, download or sort at once'}>
      <Button size="sm" data-testid="select-mode" variant={selection.on ? 'primary' : 'outline'} icon={selection.on ? <X size={14} /> : <ListChecks size={14} />} disabled={disabled} onClick={() => selection.setOn(!selection.on)}>
        {selection.on ? 'Done' : 'Select'}
      </Button>
    </Tooltip>
  );
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const bytesOfItem = (j: Item): number => j.files?.reduce((sum, f) => sum + (f.bytes ?? 0), 0) ?? 0;
const ACTIVE = ['queued', 'loading', 'running'];

export interface BulkBarProps {
  /** What is shown, in order (the quick picks work on these). */
  items: readonly Item[];
  selection: Selection;
  canWrite: boolean;
  /** Collections can be used here (the main API; not the focused studio page). */
  collections?: boolean;
  /** Viewing one collection: offer "Remove from this collection". */
  inCollection?: Collection | null;
  /** Tags to suggest in the tag dialog. */
  tagSuggestions?: readonly string[];
  /** The server deleted these. */
  onDeleted(ids: string[]): void;
  /** The server changed these (favourite, tags). */
  onUpdated(jobs: Item[]): void;
  /** Something changed that a fresh load should show (collections). */
  onChanged?(): void;
}

/** The floating bar of selection mode. */
export function BulkBar({ items, selection, canWrite, collections = true, inCollection = null, tagSuggestions = [], onDeleted, onUpdated, onChanged }: BulkBarProps) {
  const toast = useToast();
  const [confirm, setConfirm] = useState(false);
  const [cancelActive, setCancelActive] = useState(true);
  const [tagging, setTagging] = useState(false);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const order = useMemo(() => items.map((j) => j.id), [items]);
  const picked = useMemo(() => items.filter((j) => selection.selected.has(j.id)), [items, selection.selected]);
  const ids = picked.map((j) => j.id);
  const count = ids.length;
  const bytes = picked.reduce((sum, j) => sum + bytesOfItem(j), 0);
  const allFavourite = count > 0 && picked.every((j) => j.favorite);
  const cols = useQuery(['media-collections'], (signal) => api.media.collections.list({ signal }), { enabled: collections && selection.on });
  const collectionList = cols.error ? null : (cols.data?.collections ?? []);

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    try {
      await fn();
    } catch (e) {
      toast.toast({ tone: 'danger', title: `Could not ${label}`, description: errorText(e) });
    } finally {
      setBusy(null);
    }
  };

  const favourite = (on: boolean) => run(on ? 'add to favourites' : 'remove from favourites', async () => {
    const r = await api.media.bulkUpdate({ ids, favorite: on });
    onUpdated(r.jobs);
    toast.toast({ tone: 'ok', title: on ? `Starred ${plural(r.updated.length, 'result')}` : `Unstarred ${plural(r.updated.length, 'result')}` });
  });

  const download = () => {
    const ready = picked.filter((j) => j.state === 'succeeded');
    if (!ready.length) {
      toast.toast({ tone: 'warn', title: 'Nothing to download', description: 'Only finished results have files.' });
      return;
    }
    if (ready.length > 300) {
      toast.toast({ tone: 'warn', title: 'That is a lot at once', description: 'A zip holds at most 300 results. Pick fewer and download in parts.' });
      return;
    }
    void run('download', async () => {
      const { blob, name } = await api.media.bulkDownload(ready.map((j) => j.id));
      saveBlob(blob, name.replace(/\.zip$/i, ''), 'zip');
      toast.toast({ tone: 'ok', title: `Zipped ${plural(ready.length, 'result')}`, description: formatBytes(blob.size) });
    });
  };

  const addTo = (c: Collection) => run('add to the collection', async () => {
    const r = await api.media.collections.add(c.id, ids);
    invalidateQueries('media-collections');
    onChanged?.();
    toast.toast({ tone: 'ok', title: `Added ${plural(r.added.length, 'result')} to ${c.name}` });
  });
  const takeOut = (c: Collection) => run('remove from the collection', async () => {
    const r = await api.media.collections.take(c.id, ids);
    invalidateQueries('media-collections');
    onChanged?.();
    toast.toast({ tone: 'ok', title: `Took ${plural(r.removed, 'result')} out of ${c.name}`, description: 'They are still in the library.' });
  });

  const remove = async () => {
    let deleted: string[] = [];
    let busyIds: string[] = [];
    let freed = 0;
    try {
      for (let i = 0; i < ids.length; i += 500) {
        const r = await api.media.bulkDelete(ids.slice(i, i + 500), { cancelActive });
        deleted = deleted.concat(r.deleted);
        busyIds = busyIds.concat(r.busy);
        freed += r.freed_bytes;
      }
    } catch (e) {
      toast.toast({ tone: 'danger', title: 'Could not delete', description: errorText(e) });
    }
    if (deleted.length) {
      onDeleted(deleted);
      invalidateQueries('studio-picker-images');
      invalidateQueries('media-');
      toast.toast({ tone: 'ok', title: `Deleted ${plural(deleted.length, 'result')}`, description: freed ? `${formatBytes(freed)} freed on the server.` : undefined });
    }
    if (busyIds.length) toast.toast({ tone: 'warn', title: `${plural(busyIds.length, 'result')} still running`, description: 'Cancel them first, or tick "Cancel the ones still running".' });
    selection.set(busyIds);
  };

  const kindsPicked = useMemo(() => {
    const m = new Map<JobKind, number>();
    for (const j of picked) m.set(j.kind, (m.get(j.kind) ?? 0) + 1);
    return [...m.entries()];
  }, [picked]);
  const activePicked = picked.filter((j) => ACTIVE.includes(j.state)).length;
  const favouritesPicked = picked.filter((j) => j.favorite).length;

  const pickMenu: MenuEntry[] = [
    { id: 'all', label: `All shown (${order.length})`, icon: <CheckCheck size={15} />, onSelect: () => selection.set(order) },
    { id: 'failed', label: `Failed or cancelled (${failedOf(items).length})`, icon: <AlertTriangle size={15} />, onSelect: () => selection.set(failedOf(items)) },
    { id: 'invert', label: 'Invert the selection', icon: <CircleSlash size={15} />, onSelect: () => selection.set(invert(order, selection.selected)) },
    { heading: 'By age (favourites are left out)' },
    ...OLDER_THAN_CHOICES.map((c) => ({ id: `old-${c.days}`, label: `${c.label} (${olderThan(items, c.days).length})`, icon: <Clock size={15} />, onSelect: () => selection.set(olderThan(items, c.days)) })),
    { separator: true },
    { id: 'clear', label: 'Clear the selection', icon: <X size={15} />, disabled: count === 0, onSelect: () => selection.clear() },
  ];

  const collectionMenu: MenuEntry[] = collectionList === null
    ? [{ id: 'none', label: 'Collections are not available here', disabled: true }]
    : [
        ...collectionList.map((c) => ({ id: `c-${c.id}`, label: c.name, hint: `${c.count} inside`, icon: <CollectionGlyph color={c.color} icon={c.icon} size={18} />, onSelect: () => void addTo(c) })),
        ...(collectionList.length ? [{ separator: true } as const] : []),
        { id: 'new', label: 'New collection…', hint: 'Name it and put these in', icon: <Plus size={15} />, onSelect: () => setCreating(true) },
      ];

  return (
    <>
      <AnimatePresence>
        {selection.on && (
          <motion.div
            data-testid="bulk-bar"
            className="lib-bulk"
            role="toolbar"
            aria-label="Actions on the selected results"
            initial={{ opacity: 0, y: 24, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 24, scale: 0.98 }}
            transition={{ duration: 0.22, ease: [0.2, 0.8, 0.2, 1] }}
          >
            <div className="lib-bulk__count">
              <span className="lib-bulk__n mp-num" aria-live="polite">{count}</span>
              <span className="lib-bulk__what">
                <b>selected</b>
                <small className="mp-num">{count ? formatBytes(bytes) : 'Click results, shift-click for a run'}</small>
              </span>
              {kindsPicked.length > 0 && (
                <ul className="lib-bulk__kinds" aria-label="Kinds selected">
                  {kindsPicked.slice(0, 4).map(([kind, n]) => (
                    <li key={kind} title={`${n} ${kindMeta[kind].label}`}><KindIcon kind={kind} size="xs" /><span className="mp-num">{n}</span></li>
                  ))}
                  {kindsPicked.length > 4 && <li className="lib-bulk__more mp-num">+{kindsPicked.length - 4}</li>}
                </ul>
              )}
            </div>
            <Menu label="Quick picks" trigger={<Button size="sm" variant="ghost" icon={<CheckCheck size={15} />}>Pick</Button>} items={pickMenu} align="start" />
            <span className="lib-bulk__sep" aria-hidden />
            <div className="lib-bulk__acts">
              {canWrite && (
                <Tooltip content={allFavourite ? 'Remove from favourites' : 'Add to favourites'}>
                  <Button size="sm" variant="ghost" data-testid="bulk-favourite" disabled={!count || busy !== null} icon={allFavourite ? <StarOff size={15} /> : <Star size={15} />} onClick={() => void favourite(!allFavourite)}>
                    <span className="lib-bulk__label">{allFavourite ? 'Unstar' : 'Star'}</span>
                  </Button>
                </Tooltip>
              )}
              {canWrite && collections && (
                <Tooltip content="Add or remove tags, words you can filter the library by">
                  <Button size="sm" variant="ghost" data-testid="bulk-tag" disabled={!count || busy !== null} icon={<Tag size={15} />} onClick={() => setTagging(true)}>
                    <span className="lib-bulk__label">Tag</span>
                  </Button>
                </Tooltip>
              )}
              {canWrite && collections && (
                <Menu label="Add to a collection" align="end" trigger={<Button size="sm" variant="ghost" data-testid="bulk-collect" disabled={!count || busy !== null} icon={<FolderPlus size={15} />}><span className="lib-bulk__label">Collect</span></Button>} items={collectionMenu} />
              )}
              {canWrite && inCollection && (
                <Tooltip content={`Take them out of ${inCollection.name} (they stay in the library)`}>
                  <Button size="sm" variant="ghost" disabled={!count || busy !== null} icon={<FolderMinus size={15} />} onClick={() => void takeOut(inCollection)}>
                    <span className="lib-bulk__label">Take out</span>
                  </Button>
                </Tooltip>
              )}
              <Tooltip content="Download the finished ones as one zip, with a list of what each file is">
                <Button size="sm" variant="ghost" data-testid="bulk-download" disabled={!count || busy !== null} loading={busy === 'download'} icon={<FileArchive size={15} />} onClick={download}>
                  <span className="lib-bulk__label">Zip</span>
                </Button>
              </Tooltip>
              {canWrite && (
                <Button size="sm" variant="danger" data-testid="bulk-delete" disabled={!count || busy !== null} icon={<Trash2 size={15} />} onClick={() => setConfirm(true)}>
                  Delete{count ? ` ${count}` : ''}
                </Button>
              )}
            </div>
            <IconButton size="sm" variant="ghost" label="Leave selection mode" onClick={() => selection.setOn(false)}><X size={16} /></IconButton>
          </motion.div>
        )}
      </AnimatePresence>

      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        onConfirm={remove}
        danger
        title={`Delete ${plural(count, 'result')}?`}
        description="They and their files are removed from the server. This cannot be undone."
        confirmLabel={`Delete ${count}`}
      >
        <div className="lib-confirm">
          <ul className="lib-confirm__kinds" aria-label="What is selected">
            {kindsPicked.map(([kind, n]) => (
              <li key={kind}><KindIcon kind={kind} size="sm" /><b className="mp-num">{n}</b><span>{kind === '3d' ? '3D' : kind}</span></li>
            ))}
          </ul>
          <p className="lib-confirm__size"><Trash2 size={14} aria-hidden /> Frees about <b className="mp-num">{formatBytes(bytes)}</b></p>
          {favouritesPicked > 0 && <p className="lib-confirm__warn"><Star size={14} aria-hidden /> {plural(favouritesPicked, 'favourite')} included.</p>}
          {activePicked > 0 && (
            <Switch checked={cancelActive} onChange={setCancelActive} label={`Cancel the ${plural(activePicked, 'one')} still running`} description="Otherwise those are left alone and stay selected." />
          )}
        </div>
      </ConfirmDialog>

      <TagDialog open={tagging} onClose={() => setTagging(false)} items={picked} suggestions={tagSuggestions} onUpdated={onUpdated} />
      <CollectionDialog open={creating} onClose={() => setCreating(false)} ids={ids} onSaved={() => { onChanged?.(); }} />
    </>
  );
}

/** Add tags to, or take tags off, the selected results. */
function TagDialog({ open, onClose, items, suggestions, onUpdated }: { open: boolean; onClose(): void; items: readonly Item[]; suggestions: readonly string[]; onUpdated(jobs: Item[]): void }) {
  const toast = useToast();
  const [add, setAdd] = useState<string[]>([]);
  const [drop, setDrop] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const present = useMemo(() => {
    const m = new Map<string, number>();
    for (const j of items) for (const t of j.tags ?? []) m.set(t, (m.get(t) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [items]);
  const close = () => {
    setAdd([]);
    setDrop([]);
    onClose();
  };
  const save = async () => {
    setBusy(true);
    try {
      const r = await api.media.bulkUpdate({ ids: items.map((j) => j.id), add_tags: add.slice(0, 20), remove_tags: drop.slice(0, 20) });
      onUpdated(r.jobs);
      invalidateQueries('media-');
      toast.toast({ tone: 'ok', title: `Tagged ${plural(r.updated.length, 'result')}` });
      close();
    } catch (e) {
      toast.toast({ tone: 'danger', title: 'Could not change the tags', description: errorText(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={close}
      title={<span className="lib-dtitle"><Tag size={18} aria-hidden /> Tags for {plural(items.length, 'result')}</span>}
      description="Tags are short words you choose, like “logo ideas” or “keep”. Filter the library by them later."
      width={480}
      footer={<><Button variant="ghost" onClick={close}>Cancel</Button><Button variant="primary" loading={busy} disabled={!add.length && !drop.length} onClick={() => void save()}>Save tags</Button></>}
    >
      <Field label="Add tags" hint="Press Enter after each one. Up to 40 characters.">
        <ChipInput value={add} onChange={setAdd} placeholder="e.g. keep, logo ideas" validate={(v) => v.length <= 40} suggestions={suggestions} aria-label="Tags to add" />
      </Field>
      {present.length > 0 && (
        <div className="lib-tagset">
          <div className="mp-eyebrow">On these results now: click to take off</div>
          <div className="lib-tags">
            {present.map(([t, n]) => {
              const off = drop.includes(t);
              return (
                <button key={t} type="button" className={`lib-tag${off ? ' is-off' : ''}`} aria-pressed={off} onClick={() => setDrop((d) => (off ? d.filter((x) => x !== t) : [...d, t]))}>
                  <Tag size={11} aria-hidden /> {t} <small className="mp-num">{n}</small>{off && <X size={11} aria-hidden />}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </Dialog>
  );
}

/** Make a collection (optionally with `ids` in it), or edit one (`editing`). */
export function CollectionDialog({ open, onClose, ids = [], editing = null, onSaved }: { open: boolean; onClose(): void; ids?: readonly string[]; editing?: Collection | null; onSaved?(c: Collection): void }) {
  const toast = useToast();
  const [name, setName] = useState('');
  const [color, setColor] = useState<CollectionColor>('violet');
  const [icon, setIcon] = useState<CollectionIcon>('folder');
  const [busy, setBusy] = useState(false);
  const [seen, setSeen] = useState<string | null>(null);
  const key = open ? (editing?.id ?? 'new') : null;
  if (key !== seen) {
    setSeen(key);
    if (open) {
      setName(editing?.name ?? '');
      setColor(editing?.color ?? 'violet');
      setIcon(editing?.icon ?? 'folder');
    }
  }
  const save = async () => {
    setBusy(true);
    try {
      const saved = editing ? await api.media.collections.update(editing.id, { name: name.trim(), color, icon }) : await api.media.collections.create({ name: name.trim(), color, icon, ...(ids.length ? { ids: ids.slice(0, BULK_MAX) } : {}) });
      // One call takes at most BULK_MAX ids; the rest go in after.
      if (!editing && ids.length > BULK_MAX) await api.media.collections.add(saved.id, ids.slice(BULK_MAX));
      invalidateQueries('media-');
      toast.toast({ tone: 'ok', title: editing ? 'Collection saved' : `Made ${saved.name}`, description: !editing && ids.length ? `${plural(ids.length, 'result')} put in.` : undefined });
      onSaved?.(saved);
      onClose();
    } catch (e) {
      toast.toast({ tone: 'danger', title: 'Could not save the collection', description: errorText(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={<span className="lib-dtitle"><CollectionGlyph color={color} icon={icon} size={26} /> {editing ? 'Edit collection' : 'New collection'}</span>}
      description="A collection is a named group of results from any studio, like an album. A result can be in several."
      width={480}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={!name.trim()} onClick={() => void save()}>{editing ? 'Save' : 'Make collection'}</Button></>}
    >
      <Field label="Name">
        <Input value={name} maxLength={60} autoFocus placeholder="e.g. Album cover ideas" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && name.trim()) void save(); }} />
      </Field>
      <Field label="Colour">
        <div className="lib-swatches" role="radiogroup" aria-label="Colour">
          {COLLECTION_COLORS.map((c) => (
            <button key={c} type="button" role="radio" aria-checked={color === c} aria-label={c} className={`lib-swatch${color === c ? ' is-on' : ''}`} style={{ ['--lib-c' as string]: COLLECTION_HEX[c] }} onClick={() => setColor(c)} />
          ))}
        </div>
      </Field>
      <Field label="Icon">
        <div className="lib-icons" role="radiogroup" aria-label="Icon">
          {COLLECTION_ICONS.map((i) => {
            const Icon = ICONS[i];
            return (
              <button key={i} type="button" role="radio" aria-checked={icon === i} aria-label={i} className={`lib-iconpick${icon === i ? ' is-on' : ''}`} style={{ ['--lib-c' as string]: COLLECTION_HEX[color] }} onClick={() => setIcon(i)}>
                <Icon size={17} aria-hidden />
              </button>
            );
          })}
        </div>
      </Field>
    </Dialog>
  );
}

/** A small "N selected" badge for headers. */
export function SelectedBadge({ selection }: { selection: Selection }): ReactNode {
  if (!selection.on) return null;
  return <Badge tone="info" size="sm" icon={<ListChecks size={11} />}>{selection.selected.size} selected</Badge>;
}
