/**
 * Container workspaces in the UI: the runtime status (Docker / Podman), the "work in a container" form used by the
 * environment picker and the Environments screen, and the Containers tab (defaults and the list of containers).
 */
import { useState } from 'react';
import { ArrowRight, CircleStop, Container, Download, FolderOpen, Globe, Laptop, Package, RefreshCw, ShieldCheck, Terminal, Trash2, Wifi, WifiOff } from 'lucide-react';
import { Badge, Button, Callout, ConfirmDialog, EmptyState, Field, IconButton, Input, Segmented, Spinner, Switch } from '@moonpie/ui';
import { CONTAINER_IMAGE_PRESETS, isValidImage, type ContainerDetectResult, type ContainerRuntimeSetting, type ContainerWorkspaceInfo } from '../../shared/container';
import type { EnvSpec } from '../../shared/types';
import { call, errorMessage } from '../lib/ipc';
import { useApp, useSettings } from '../lib/store';
import { LoadError, PathField, Section, StatusDot, useAsync } from './common';
import './container-env.css';

const runtimeName = (r: string) => (r === 'docker' ? 'Docker' : 'Podman');

/** Docker / Podman status: which one is used, or why none works. */
export function RuntimeStatus({ detect, compact = false }: { detect: { data: ContainerDetectResult | null; loading: boolean; error: string | null; reload: () => void }; compact?: boolean }) {
  const { data, loading, error } = detect;
  if (loading && !data)
    return (
      <div className="ctr-runtime muted small row">
        <Spinner size={14} /> Looking for Docker and Podman…
      </div>
    );
  if (error) return <Callout tone="danger" title="Could not check for Docker or Podman">{error}</Callout>;
  if (!data) return null;
  const chosen = data.probes.find((p) => p.runtime === data.chosen);
  if (chosen)
    return (
      <div className="ctr-runtime row" data-testid="container-runtime-ok">
        <Badge tone="ok" dot icon={<Container size={13} />}>
          {runtimeName(chosen.runtime)} {chosen.version ?? ''}
        </Badge>
        {!compact && <span className="muted small">Commands run in a container; files stay in the folder on this computer.</span>}
        <IconButton label="Check again" size="sm" onClick={detect.reload}>
          <RefreshCw size={14} />
        </IconButton>
      </div>
    );
  return (
    <Callout
      tone="warn"
      title="No container runtime is ready"
      action={
        <Button size="sm" icon={<RefreshCw size={14} />} onClick={detect.reload}>
          Check again
        </Button>
      }
    >
      <ul className="ctr-probes" data-testid="container-runtime-missing">
        {data.probes.map((p) => (
          <li key={p.runtime}>
            <strong>{runtimeName(p.runtime)}:</strong> {p.error ?? 'works, but another runtime is selected in the Containers tab.'}
          </li>
        ))}
      </ul>
    </Callout>
  );
}

export function useContainerDetect(active = true) {
  return useAsync(async () => (active ? call('container.detect', {}) : null), [active]);
}

/** Image name with one-click presets. */
function ImageField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const bad = value.trim() !== '' && !isValidImage(value.trim());
  return (
    <Field label="Image" hint="Any Docker image. It is downloaded the first time." error={bad ? 'Not a valid image name, e.g. node:22-bookworm-slim' : undefined}>
      <div className="stack stack--tight">
        <Input className="mono" value={value} onChange={(e) => onChange(e.target.value)} placeholder="node:22-bookworm-slim" spellCheck={false} data-testid="container-image" />
        <div className="ctr-presets">
          {CONTAINER_IMAGE_PRESETS.map((p) => (
            <button key={p.image} type="button" className="ctr-preset" data-active={p.image === value.trim() || undefined} title={`${p.image}: ${p.hint}`} onClick={() => onChange(p.image)}>
              <Package size={13} />
              {p.label}
            </button>
          ))}
        </div>
      </div>
    </Field>
  );
}

function NetworkSwitch({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  return (
    <Switch
      checked={value}
      onChange={onChange}
      label={
        <span className="ctr-inline">
          {value ? <Wifi size={14} /> : <WifiOff size={14} />} Network {value ? 'on' : 'off'}
        </span>
      }
      description={value ? 'Commands may download packages and reach the internet.' : 'No network at all inside the container: safer for code you do not trust.'}
    />
  );
}

function isAbsolute(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
}

/** The form: folder, image and network. Calls `onPick` with a container EnvSpec. */
export function ContainerEnvForm({ value, onPick, onCancel, submitLabel = 'Work in a container' }: { value?: EnvSpec | null; onPick: (env: EnvSpec) => void; onCancel?: () => void; submitLabel?: string }) {
  const settings = useSettings();
  const home = useApp((s) => s.app?.homeDir ?? '');
  const initial = value?.kind === 'container' ? value : null;
  const [folder, setFolder] = useState(initial?.cwd ?? (value?.kind === 'local' ? value.cwd : (settings.recentFolders[0] ?? home)));
  const [image, setImage] = useState(initial?.image ?? settings.container.defaultImage);
  const [network, setNetwork] = useState(initial?.network ?? settings.container.defaultNetwork);
  const detect = useContainerDetect();
  const ready = !!detect.data?.chosen;
  const ok = isAbsolute(folder.trim()) && isValidImage(image.trim());

  return (
    <div className="stack" data-testid="container-form">
      <RuntimeStatus detect={detect} compact />
      <Field label="Folder on this computer" hint="Shared with the container. The agent's file edits land here.">
        <PathField value={folder} onChange={setFolder} placeholder="/path/to/folder" title="Choose a working folder" testId="container-folder" />
      </Field>
      <ImageField value={image} onChange={setImage} />
      <NetworkSwitch value={network} onChange={setNetwork} />
      <div className="row row--end">
        {onCancel && <Button onClick={onCancel}>Cancel</Button>}
        <Button
          variant="primary"
          icon={<Container size={15} />}
          disabled={!ok}
          title={ready ? undefined : 'Docker or Podman must be running before the first command.'}
          onClick={() => onPick({ kind: 'container', cwd: folder.trim().replace(/(.)[\\/]+$/, '$1'), image: image.trim(), network })}
          data-testid="env-container-use"
        >
          {submitLabel}
        </Button>
      </div>
    </div>
  );
}

/** How a container workspace works, drawn: folder on this computer, shared into the box where commands run. */
export function ContainerDiagram() {
  return (
    <div className="ctr-diagram" aria-label="Files stay in your folder; commands run inside the container" role="img">
      <div className="ctr-diagram__side">
        <Laptop size={22} />
        <span className="ctr-diagram__title">This computer</span>
        <span className="ctr-diagram__chip">
          <FolderOpen size={13} /> your folder
        </span>
        <span className="muted tiny">Read, Edit, Write</span>
      </div>
      <div className="ctr-diagram__link" aria-hidden>
        <span>bind mount</span>
        <ArrowRight size={16} />
      </div>
      <div className="ctr-diagram__side ctr-diagram__side--box">
        <Container size={22} />
        <span className="ctr-diagram__title">Container</span>
        <span className="ctr-diagram__chip">
          <Terminal size={13} /> bash, npm, pip…
        </span>
        <span className="muted tiny">every shell command</span>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------ Containers tab */

export function ContainersTab({ onStart }: { onStart: (env: EnvSpec) => void }) {
  const settings = useSettings();
  const updateSettings = useApp((s) => s.updateSettings);
  const toast = useApp((s) => s.toast);
  const detect = useContainerDetect();
  const list = useAsync(async () => (detect.data?.chosen || detect.data?.probes.some((p) => p.available) ? call('container.list', {}) : []), [detect.data]);
  const [busy, setBusy] = useState<string | null>(null);
  const [removing, setRemoving] = useState<ContainerWorkspaceInfo | null>(null);
  const [pulling, setPulling] = useState(false);
  const [defaultImage, setDefaultImage] = useState(settings.container.defaultImage);

  const act = async (name: string, what: 'stop' | 'remove') => {
    setBusy(name);
    try {
      await call(what === 'stop' ? 'container.stop' : 'container.remove', { name });
      toast('ok', what === 'stop' ? 'Container stopped' : 'Container deleted', what === 'stop' ? 'It starts again when an agent next works there.' : 'The folder and its files are untouched.');
      list.reload();
    } catch (err) {
      toast('danger', what === 'stop' ? 'Could not stop the container' : 'Could not delete the container', errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const pull = async () => {
    setPulling(true);
    try {
      const res = await call('container.pull', { image: settings.container.defaultImage });
      if (res.ok) toast('ok', 'Image downloaded', settings.container.defaultImage);
      else toast('danger', 'Could not download the image', res.error);
    } catch (err) {
      toast('danger', 'Could not download the image', errorMessage(err));
    } finally {
      setPulling(false);
    }
  };

  const containers = list.data ?? [];
  return (
    <div className="stack stack--loose" data-testid="containers-tab">
      <div className="grid grid--2 places__top">
        <Section title="Work in a container" description="The agent edits files in a folder on this computer, and every command it runs happens inside a Docker or Podman container that can see only that folder.">
          <div className="pcard stack">
            <ContainerEnvForm onPick={onStart} submitLabel="Start a session here" />
          </div>
        </Section>
        <Section title="How it works">
          <div className="pcard stack">
            <ContainerDiagram />
            <ul className="ctr-facts">
              <li>
                <ShieldCheck size={15} /> Commands cannot see the rest of your computer, only the shared folder.
              </li>
              <li>
                <WifiOff size={15} /> Turn the network off for code you do not trust.
              </li>
              <li>
                <Container size={15} /> One container per folder and image. It stays around, so installed tools are kept between sessions.
              </li>
            </ul>
          </div>
        </Section>
      </div>

      <Section title="Defaults" description="Used when you pick a container in the environment picker.">
        <div className="pcard stack">
          <Field label="Runtime" hint="Auto uses Docker when it works, otherwise Podman.">
            <Segmented<ContainerRuntimeSetting>
              aria-label="Container runtime"
              value={settings.container.runtime}
              onChange={(runtime) => void updateSettings({ container: { runtime } }).then(() => detect.reload())}
              options={[
                { value: 'auto', label: 'Auto', icon: <RefreshCw size={14} /> },
                { value: 'docker', label: 'Docker', icon: <Container size={14} /> },
                { value: 'podman', label: 'Podman', icon: <Package size={14} /> },
              ]}
            />
          </Field>
          <RuntimeStatus detect={detect} />
          <ImageField value={defaultImage} onChange={setDefaultImage} />
          <div className="row">
            <Button
              disabled={defaultImage.trim() === settings.container.defaultImage || !isValidImage(defaultImage.trim())}
              onClick={() => void updateSettings({ container: { defaultImage: defaultImage.trim() } })}
              data-testid="container-default-save"
            >
              Save default image
            </Button>
            <Button icon={<Download size={15} />} loading={pulling} disabled={!detect.data?.chosen} onClick={() => void pull()} title="Download the default image now so the first command does not wait for it.">
              Download it now
            </Button>
          </div>
          <NetworkSwitch value={settings.container.defaultNetwork} onChange={(defaultNetwork) => void updateSettings({ container: { defaultNetwork } })} />
          <Switch
            checked={settings.container.stopOnQuit}
            onChange={(stopOnQuit) => void updateSettings({ container: { stopOnQuit } })}
            label="Stop containers when Moon-Pie quits"
            description="They are kept, with everything installed in them, and start again on next use."
          />
        </div>
      </Section>

      <Section
        title="Workspace containers"
        description="Containers this app created. Deleting one removes the container and what was installed in it; your folder is not touched."
        actions={
          <IconButton label="Reload" size="sm" onClick={list.reload}>
            <RefreshCw size={14} />
          </IconButton>
        }
      >
        {list.error && !list.data ? (
          <LoadError title="Could not list the containers" error={list.error} onRetry={list.reload} />
        ) : list.loading && !list.data ? (
          <div className="center" style={{ height: 80 }}>
            <Spinner />
          </div>
        ) : containers.length === 0 ? (
          <EmptyState compact title="No workspace containers yet" description="One appears here the first time an agent runs a command in a container workspace." />
        ) : (
          <div className="ctr-list" data-testid="container-list">
            {containers.map((c) => (
              <div key={`${c.runtime}:${c.name}`} className="ctr-row" data-running={c.running || undefined}>
                <StatusDot tone={c.running ? 'ok' : 'neutral'} pulse={c.running} />
                <span className="ctr-row__icon">
                  <Container size={18} />
                </span>
                <span className="grow truncate">
                  <span className="listrow__title mono">{c.folder || c.name}</span>
                  <span className="listrow__sub">
                    {' '}
                    {c.image} · {runtimeName(c.runtime)} · {c.status}
                  </span>
                </span>
                <Badge size="sm" tone={c.network ? 'accent' : 'warn'} icon={c.network ? <Globe size={12} /> : <WifiOff size={12} />}>
                  {c.network ? 'Network' : 'Offline'}
                </Badge>
                {c.running && (
                  <Button size="sm" icon={<CircleStop size={14} />} loading={busy === c.name} onClick={() => void act(c.name, 'stop')}>
                    Stop
                  </Button>
                )}
                <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} disabled={busy === c.name} onClick={() => setRemoving(c)}>
                  Delete
                </Button>
              </div>
            ))}
          </div>
        )}
      </Section>

      <ConfirmDialog
        open={!!removing}
        onClose={() => setRemoving(null)}
        onConfirm={async () => {
          const c = removing;
          setRemoving(null);
          if (c) await act(c.name, 'remove');
        }}
        title="Delete this container?"
        description="Tools and packages installed inside it are lost. The folder on this computer and its files stay as they are."
        confirmLabel="Delete container"
        danger
      />
    </div>
  );
}
