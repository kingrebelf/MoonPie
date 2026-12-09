import { useCallback, useMemo } from 'react';
import { Navigate, useNavigate, useParams, useSearchParams } from 'react-router';
import { KindBadge } from '@moonpie/ui';
import { useAuth } from '../../app/auth';
import { Page } from '../../components/Page';
import { STUDIO_TAB_IDS, isStudioKindId } from './kinds';
import type { StudioTabId } from './kinds';
import { StudioView } from './StudioView';
import { useHiddenStudioTabs } from '../../app/studioAvailability';
import type { StudioHost } from './StudioView';

/** The Studio inside the app shell: the tab is the route, the open job a query parameter, the scopes those of the role. */
export default function StudioPage() {
  const params = useParams();
  if (!isStudioKindId(params['kind'])) return <Navigate to="/studio/images" replace />;
  return <Routed tabId={params['kind']} />;
}

function Routed({ tabId }: { tabId: StudioTabId }) {
  const { has } = useAuth();
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();
  const job = search.get('job');
  const setJob = useCallback((id: string | null) => {
    setSearch((p) => {
      const next = new URLSearchParams(p);
      if (id) next.set('job', id);
      else next.delete('job');
      return next;
    }, { replace: !id });
  }, [setSearch]);
  const goTab = useCallback((id: StudioTabId) => navigate(`/studio/${id}`), [navigate]);
  // Tabs whose engine this server does not have are hidden (studioAvailability.ts); the open one always stays.
  const hidden = useHiddenStudioTabs();
  const tabs = useMemo(() => STUDIO_TAB_IDS.filter((id) => id === tabId || !hidden.has(id)), [hidden, tabId]);
  const host = useMemo<StudioHost>(() => ({ tabs, has, who: 'your role', goTab, job, setJob, apiPrefix: '', avatarPage: true }), [tabs, has, goTab, job, setJob]);
  return (
    <StudioView
      tabId={tabId}
      host={host}
      chrome={({ tab, tabs, children, incognito }) => (
        <Page className={`st-page${incognito ? ' st-page--incognito' : ''}`} width="wide" eyebrow="Studio" title={tab.title} icon={<KindBadge kind={tab.kind} size={40} title="" />} description={tab.blurb} toolbar={tabs} actions={incognito}>
          {children}
        </Page>
      )}
    />
  );
}
