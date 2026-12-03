/**
 * Models: the server's model library in the app. Installed models with sizes and GPU fit, the default model,
 * Discover (Hugging Face), Downloads with progress, and Add (a link, a file on the server, an upload from this
 * computer). Managing needs an admin key; any other key sees which models it may use, read-only.
 */
import { useEffect, useState } from 'react';
import { Boxes, CloudDownload, Compass, ExternalLink, Library, Lock, PackagePlus, RefreshCw, Star } from 'lucide-react';
import { Badge, Button, Callout, EmptyState, IconButton, OfflineSatellite, Select, Spinner, Tabs, Tooltip, tabPanelProps } from '@moonpie/ui';
import { downloadSummary, type HardwareProfile, type ModelDownloadList, type ModelLibrary, type ModelsAccess } from '../../shared/models-api';
import { modelsPageUrl } from '../../shared/server-links';
import { call, errorMessage } from '../lib/ipc';
import { useApp, useSettings } from '../lib/store';
import { PageHeader, useInterval } from '../components/common';
import { LibraryTab } from './models/Library';
import { DiscoverTab } from './models/Discover';
import { DownloadsTab } from './models/Downloads';
import { AddTab } from './models/AddModel';
import { FamilyAvatar, familyOf } from './models/parts';
import './models/models.css';
import { callOrToast } from '../lib/call-or-toast';

type Tab = 'installed' | 'discover' | 'downloads' | 'add';
const TABS: Tab[] = ['installed', 'discover', 'downloads', 'add'];

/** What a key without admin sees: the models it may use, and which one is the default. */
function ReadOnly({ access, serverUrl }: { access: ModelsAccess; serverUrl: string }) {
  return (
    <div className="stack stack--loose" data-testid="models-readonly">
      <Callout tone="info" icon={<Lock size={17} />} title="Managing models needs an admin key">
        This key can use the models below. To find, download, add or remove models, or to change the default, connect with a key that has the <span className="mono">admin</span> scope.
      </Callout>
      {access.models.length === 0 ? (
        <EmptyState title="No models for this key" description={access.error ?? 'The server lists no models this key may use.'} />
      ) : (
        <div className="mm-cards">
          {access.models.map((m) => (
            <article key={m.id} className={`mm-card${m.id === access.defaultModel ? ' mm-card--default' : ''}`}>
              <div className="mm-card__head">
                <FamilyAvatar family={familyOf(m.id)} name={m.label} size={36} />
                <div className="mm-card__titles">
                  <strong className="mp-truncate">{m.label}</strong>
                  <span className="mono tiny muted mp-truncate">{m.id}</span>
                </div>
                {m.id === access.defaultModel && (
                  <Badge size="sm" tone="gold" icon={<Star size={11} />}>
                    Default
                  </Badge>
                )}
              </div>
              <div className="mm-card__facts">
                {m.contextWindow ? <span className="mp-num">{Math.round(m.contextWindow / 1024)}k context</span> : null}
                {m.vision ? <Badge size="sm" tone="info">Vision</Badge> : null}
              </div>
            </article>
          ))}
        </div>
      )}
      <p className="muted small">
        The owner can also manage models in the web UI: <span className="mono selectable">{modelsPageUrl(serverUrl)}</span>
      </p>
    </div>
  );
}

export default function ModelsScreen() {
  const settings = useSettings();
  const go = useApp((s) => s.go);
  const routeArg = useApp((s) => s.routeArg);
  const [serverId, setServerId] = useState<string | null>(settings.activeServerId ?? settings.servers[0]?.id ?? null);
  const [tab, setTab] = useState<Tab>(TABS.includes(routeArg as Tab) ? (routeArg as Tab) : 'installed');
  const [access, setAccess] = useState<ModelsAccess | null>(null);
  const [lib, setLib] = useState<ModelLibrary | null>(null);
  const [hw, setHw] = useState<HardwareProfile | null>(null);
  const [downloads, setDownloads] = useState<ModelDownloadList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const server = settings.servers.find((s) => s.id === serverId) ?? null;

  const loadLibrary = async (id: string) => {
    const [l, h] = await Promise.all([call('models.library', { serverId: id }), call('models.hardware', { serverId: id }).catch(() => null)]);
    setLib(l);
    setHw(h);
  };
  const loadDownloads = async (id: string) => setDownloads(await call('models.downloads.list', { serverId: id }));
  const load = async (id = serverId) => {
    if (!id) return;
    setLoading(true);
    try {
      const a = await call('models.access', { serverId: id });
      setAccess(a);
      if (a.admin) await Promise.all([loadLibrary(id), loadDownloads(id)]);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    setAccess(null);
    setLib(null);
    setHw(null);
    setDownloads(null);
    setError(null);
    void load(serverId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverId]);
  // Downloads move: poll them (quickly while one runs), and the library now and then.
  const active = downloads ? downloadSummary(downloads.downloads).active : 0;
  useInterval(() => {
    if (!document.hidden && serverId && access?.admin) void loadDownloads(serverId).catch(() => undefined);
  }, serverId && access?.admin ? (active ? 2000 : 8000) : null);
  useInterval(() => {
    if (!document.hidden && serverId && access?.admin) void loadLibrary(serverId).catch(() => undefined);
  }, serverId && access?.admin ? 15_000 : null);

  const refresh = () => {
    if (!serverId) return;
    void Promise.all([loadLibrary(serverId), loadDownloads(serverId)]).catch((err) => setError(errorMessage(err)));
  };

  if (!server || !serverId) {
    return (
      <div className="page">
        <div className="page__inner page__inner--narrow">
          <PageHeader icon={<Boxes size={22} />} title="Models" />
          <EmptyState illustration={<OfflineSatellite />} artWidth={200} title="No server yet" description="Add a Moon-Pie server to manage its models." action={<Button variant="primary" onClick={() => go('settings', 'servers')}>Open Settings</Button>} />
        </div>
      </div>
    );
  }

  return (
    <div className="page" data-testid="models-screen">
      <div className="page__inner">
        <PageHeader
          icon={<Boxes size={22} />}
          title="Models"
          description={access?.admin ? 'Find models that fit this server, download them, add files and choose the default.' : 'The models this key may use.'}
          actions={
            <>
              {settings.servers.length > 1 && <Select value={serverId} onChange={setServerId} options={settings.servers.map((s) => ({ value: s.id, label: s.name }))} aria-label="Server" />}
              <Tooltip content="The same library in the web UI (opens your browser)">
                <IconButton label="Open in the web UI" onClick={() => void callOrToast('app.openExternal', { url: modelsPageUrl(server.url) }, 'Could not open the browser')}>
                  <ExternalLink size={16} />
                </IconButton>
              </Tooltip>
              <IconButton label="Refresh" onClick={() => void load()}>
                <RefreshCw size={16} className={loading ? 'spin' : undefined} />
              </IconButton>
            </>
          }
        />
        {error && !access ? (
          <EmptyState illustration={<OfflineSatellite />} artWidth={200} title="The server did not answer" description={error} action={<Button onClick={() => void load()}>Try again</Button>} />
        ) : !access ? (
          <div className="center" style={{ height: 300 }}>
            <Spinner size={28} />
          </div>
        ) : !access.admin ? (
          <ReadOnly access={access} serverUrl={server.url} />
        ) : (
          <div className="stack stack--loose">
            {error && (
              <Callout tone="warn" title="The last refresh failed">
                {error}
              </Callout>
            )}
            <Tabs
              id="models-tabs"
              aria-label="Models"
              value={tab}
              onChange={setTab}
              tabs={[
                { id: 'installed', label: 'Installed', icon: <Library size={15} />, ...(lib ? { count: lib.llm.length } : {}) },
                { id: 'discover', label: 'Discover', icon: <Compass size={15} /> },
                { id: 'downloads', label: 'Downloads', icon: <CloudDownload size={15} />, ...(active ? { count: active } : {}) },
                { id: 'add', label: 'Add', icon: <PackagePlus size={15} /> },
              ]}
            />
            <div {...tabPanelProps('models-tabs', tab)} className="mm-panel">
              {tab === 'installed' &&
                (lib ? (
                  <LibraryTab serverId={serverId} lib={lib} hw={hw} onChanged={refresh} />
                ) : (
                  <div className="center" style={{ height: 200 }}>
                    <Spinner size={24} />
                  </div>
                ))}
              {tab === 'discover' && <DiscoverTab serverId={serverId} hw={hw} onDownloaded={() => (setTab('downloads'), refresh())} />}
              {tab === 'downloads' && <DownloadsTab serverId={serverId} list={downloads} lib={lib} onChanged={refresh} />}
              {tab === 'add' && (
                <AddTab
                  serverId={serverId}
                  modelsDir={lib?.models_dir ?? null}
                  onChanged={(next) => {
                    if (next) setTab(next);
                    refresh();
                  }}
                />
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
