/**
 * The model library: Discover (recommendations and Hugging Face search, a repository's quant table), Installed,
 * Downloads, Add from file and Health (is each model worker installed; its self-check). Used by Settings → Model library and by the Models page; the tab and the open
 * repository live in the URL (`?tab=`, `?repo=owner/name`), so a link or a reload lands on the same view.
 */
import { useCallback } from 'react';
import { Compass, CloudDownload, FolderInput, HeartPulse, Library } from 'lucide-react';
import { useSearchParams } from 'react-router';
import { Tabs, tabPanelProps } from '@moonpie/ui';
import { useQuery, api } from '../../api';
import { InstalledModels, useLibrary } from '../settings/sections/ModelsSection';
import { AddFromFileTab } from './AddFromFileTab';
import { useSendingUploads } from './upload-store';
import { DiscoverTab } from './DiscoverTab';
import { DownloadsTab } from './DownloadsTab';
import { HealthTab } from './HealthTab';
import { RepoView } from './RepoView';
import './models.css';

export type LibraryTab = 'discover' | 'installed' | 'downloads' | 'add' | 'health';
const TABS: LibraryTab[] = ['discover', 'installed', 'downloads', 'add', 'health'];

export function ModelLibraryTabs() {
  const [params, setParams] = useSearchParams();
  const raw = params.get('tab');
  const tab: LibraryTab = TABS.includes(raw as LibraryTab) ? (raw as LibraryTab) : params.get('repo') ? 'discover' : 'installed';
  const repo = params.get('repo');
  const go = useCallback((next: LibraryTab, extra: Record<string, string | null> = {}) => {
    setParams((p) => {
      const out = new URLSearchParams(p);
      out.set('tab', next);
      for (const [k, v] of Object.entries({ repo: null, ...extra })) {
        if (v === null) out.delete(k);
        else out.set(k, v);
      }
      return out;
    });
  }, [setParams]);
  const lib = useLibrary();
  const downloads = useQuery('model-downloads', (signal) => api.modelDownloads.list({ signal }), { refreshMs: 5000 });
  const active = (downloads.data?.downloads ?? []).filter((d) => d.state === 'queued' || d.state === 'downloading' || d.state === 'verifying').length;
  const ids = (lib.data?.llm ?? []).map((m) => m.model.id);
  // Uploads from this computer go on while another tab is open: count them on their tab.
  const uploading = useSendingUploads();

  return (
    <div className="ml-library" data-testid="model-library">
      <Tabs
        id="model-library" aria-label="Model library" value={tab} onChange={(t) => go(t)}
        tabs={[
          { id: 'discover', label: 'Discover', icon: <Compass size={15} /> },
          { id: 'installed', label: 'Installed', icon: <Library size={15} />, count: lib.data?.llm.length },
          { id: 'downloads', label: 'Downloads', icon: <CloudDownload size={15} />, ...(active ? { count: active } : {}) },
          { id: 'add', label: 'Add from file', icon: <FolderInput size={15} />, ...(uploading ? { count: uploading } : {}) },
          { id: 'health', label: 'Health', icon: <HeartPulse size={15} /> },
        ]}
      />
      <div className="ml-panel" {...tabPanelProps('model-library', tab)}>
        {tab === 'discover' && (repo
          ? <RepoView id={repo} onBack={() => go('discover')} onDownloaded={() => go('downloads')} />
          : <DiscoverTab onOpenRepo={(id) => go('discover', { repo: id })} />)}
        {tab === 'installed' && <InstalledModels />}
        {tab === 'downloads' && <DownloadsTab takenIds={ids} />}
        {tab === 'add' && <AddFromFileTab modelsDir={lib.data?.models_dir ?? null} />}
        {tab === 'health' && <HealthTab />}
      </div>
    </div>
  );
}
