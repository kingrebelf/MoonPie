import { lazy, Suspense, type ComponentType } from 'react';
import { createBrowserRouter, Link, Navigate, Outlet, RouterProvider, useLocation } from 'react-router';
import { MotionConfig } from 'motion/react';
import { Button, EmptyState, LogoLoader, NightSky, NotFoundCrater, ToastProvider, useTheme } from '@moonpie/ui';
import type { Scope } from '../api';
import { AuthProvider, useAuth } from './auth';
import { AppShell, ErrorBoundary } from './AppShell';
import { homeFor, homeLabel, roleHas } from './nav';

// Every view is its own chunk; three.js, the chart kit and the markdown renderer ride with the views that use them.
const page = <T extends ComponentType>(load: () => Promise<{ default: T }>) => lazy(load);
const LoginPage = page(() => import('../pages/auth/LoginPage'));
const SetupPage = page(() => import('../pages/auth/SetupPage'));
const AccountStepsPage = page(() => import('../pages/auth/AccountStepsPage'));
const RecoverPage = page(() => import('../pages/auth/RecoverPage'));
const VerifyEmailPage = page(() => import('../pages/auth/VerifyEmailPage'));
const MonitorPage = page(() => import('../pages/monitor/MonitorPage'));
const WorkflowsPage = page(() => import('../pages/workflows/WorkflowsPage'));
// Oven Window: a full-screen wall view, drawn by the gate outside the shell (pages/oven/OvenPage.tsx).
const OvenPage = page(() => import('../pages/oven/OvenPage'));
const ChatPage = page(() => import('../pages/chat/ChatPage'));
const ProjectsPage = page(() => import('../pages/agents/ProjectsPage'));
const ProjectPage = page(() => import('../pages/agents/ProjectPage'));
const SessionPage = page(() => import('../pages/agents/SessionPage'));
const FleetsPage = page(() => import('../pages/agents/FleetsPage'));
const SchedulesPage = page(() => import('../pages/schedules/SchedulesPage'));
const StudioPage = page(() => import('../pages/studio/StudioPage'));
const LibraryPage = page(() => import('../pages/library/LibraryPage'));
const AvatarPage = page(() => import('../pages/avatar/AvatarPage'));
const LivePage = page(() => import('../pages/live/LivePage'));
const ClisPage = page(() => import('../pages/clis/ClisPage'));
const KeysPage = page(() => import('../pages/keys/KeysPage'));
const SettingsPage = page(() => import('../pages/settings/SettingsPage'));
const DocsPage = page(() => import('../pages/docs/DocsPage'));
const ExplorerPage = page(() => import('../pages/docs/ExplorerPage'));
const DownloadsPage = page(() => import('../pages/downloads/DownloadsPage'));
const MemoryPage = page(() => import('../pages/memory/MemoryPage'));
const GalleryPage = page(() => import('../pages/gallery/GalleryPage'));
const ModelsPage = page(() => import('../pages/models/ModelsPage'));
const QueuePage = page(() => import('../pages/queue/QueuePage'));
const LogsPage = page(() => import('../pages/logs/LogsPage'));
const IncidentsPage = page(() => import('../pages/incidents/IncidentsPage'));

function FullScreenLoader() {
  return (
    <div className="boot">
      <NightSky />
      <LogoLoader size={96} label="Warming the oven…" />
    </div>
  );
}

/** Sends signed-out visitors to /login (or /setup on first run) and keeps signed-in ones out of those pages. */
function Gate({ area }: { area: 'app' | 'public' }) {
  const { status, signedOutReason, user, pending } = useAuth();
  const loc = useLocation();
  if (status === 'loading') return <FullScreenLoader />;
  if (area === 'app') {
    if (status === 'setup') return <Navigate to="/setup" replace />;
    if (status === 'anonymous') {
      // A session that ended under the user comes back to where they were; a deliberate sign-out starts fresh.
      const from = signedOutReason === 'signed_out' ? undefined : loc.pathname + loc.search;
      return <Navigate to="/login" replace state={from ? { from } : null} />;
    }
    // A password someone else chose is replaced first (the server allows nothing else), then two-factor sign-in is
    // turned on where the server requires it (likewise enforced), then an owner adds a recovery email. The email link
    // (/verify-email) may finish the last step itself.
    if (pending === 'password' || pending === 'totp' || (pending === 'email' && loc.pathname !== '/verify-email')) {
      return (
        <ErrorBoundary>
          <Suspense fallback={<FullScreenLoader />}>
            <AccountStepsPage />
          </Suspense>
        </ErrorBoundary>
      );
    }
    if (loc.pathname === '/verify-email') {
      return (
        <ErrorBoundary>
          <Suspense fallback={<FullScreenLoader />}>
            <VerifyEmailPage />
          </Suspense>
        </ErrorBoundary>
      );
    }
    if (loc.pathname === '/oven') {
      return (
        <ErrorBoundary>
          <Suspense fallback={<FullScreenLoader />}>
            <OvenPage />
          </Suspense>
        </ErrorBoundary>
      );
    }
    return <AppShell />;
  }
  if (status === 'authenticated') {
    const from = (loc.state as { from?: string } | null)?.from;
    return <Navigate to={from && from !== '/login' && from !== '/setup' ? from : '/'} replace />;
  }
  // First run: everything leads to the wizard, except the login page (an owner may exist already while setup is open).
  if (status === 'setup' && loc.pathname !== '/setup' && (loc.pathname !== '/login' || user)) return <Navigate to={`/setup${loc.search}`} replace />;
  if (status === 'anonymous' && loc.pathname === '/setup') return <Navigate to="/login" replace />;
  return (
    <ErrorBoundary>
      <Suspense fallback={<FullScreenLoader />}>
        <Outlet />
      </Suspense>
    </ErrorBoundary>
  );
}

/** What each role is for, in the words of the "not for your role" page. */
const ROLE_CAN = {
  owner: 'everything',
  operator: 'the monitor, chat, agents, the studios and its own API keys',
  viewer: 'the monitor',
} as const;

/** Shown instead of a page whose routes the signed-in role may not call. No request is made. */
function NoAccess({ scope }: { scope: Scope }) {
  const { role, user } = useAuth();
  return (
    <div className="shell__crash" data-testid="no-access">
      <EmptyState
        illustration={<NotFoundCrater />}
        title="Not available for your role"
        description={
          <>
            You are signed in as <b>{user?.username}</b>, a{role === 'owner' || role === 'operator' ? 'n' : ''} <b>{role}</b>. That role can use {role ? ROLE_CAN[role] : 'nothing'};
            this page needs the <code className="mp-mono">{scope}</code> permission. Ask the owner if you need more.
          </>
        }
        action={<Link className="mp-btn mp-btn--primary" to={homeFor(role)}>{homeLabel(role)}</Link>}
      />
    </div>
  );
}

/** Scope guard: the page is drawn only for roles that hold the scope its routes need on the server. */
function Need({ scope }: { scope: Scope }) {
  const { role, scopes } = useAuth();
  if (!roleHas(role, scope, scopes)) return <NoAccess scope={scope} />;
  return <Outlet />;
}

function Home() {
  const { role } = useAuth();
  return <Navigate to={homeFor(role)} replace />;
}

function NotFound() {
  return (
    <div className="shell__crash">
      <EmptyState
        illustration={<NotFoundCrater />}
        title="Nothing but a crater here"
        description="That page does not exist, or it moved. The pie is elsewhere."
        action={<Button variant="primary" onClick={() => history.back()}>Go back</Button>}
      />
    </div>
  );
}

const router = createBrowserRouter([
  {
    element: <Gate area="public" />,
    children: [
      { path: '/login', element: <LoginPage /> },
      { path: '/setup', element: <SetupPage /> },
      { path: '/recover', element: <RecoverPage /> },
    ],
  },
  {
    element: <Gate area="app" />,
    children: [
      { path: '/', element: <Home /> },
      // Drawn by the gate itself (full screen, outside the shell); listed so the address is known to the router.
      { path: '/verify-email', element: null },
      { element: <Need scope="monitor:read" />, children: [{ path: '/monitor', element: <MonitorPage /> }, { path: '/incidents', element: <IncidentsPage /> }] },
      {
        element: <Need scope="llm" />,
        children: [
          { path: '/chat', element: <ChatPage /> },
          { path: '/chat/:conversationId', element: <ChatPage /> },
          { path: '/docs', element: <DocsPage /> },
          { path: '/api-explorer', element: <ExplorerPage /> },
          // The frontier CLIs (docs/FRONTIER-CLIS.md): sign-ins, sessions, approvals, terminals.
          { path: '/clis', element: <ClisPage /> },
          { path: '/docs/:sectionId', element: <DocsPage /> },
        ],
      },
      {
        element: <Need scope="agents" />,
        children: [
          { path: '/agents', element: <ProjectsPage /> },
          { path: '/agents/projects/:projectId', element: <ProjectPage /> },
          { path: '/agents/sessions/:sessionId', element: <SessionPage /> },
          { path: '/agents/fleets', element: <FleetsPage /> },
          { path: '/agents/fleets/:fleetId', element: <FleetsPage /> },
          { path: '/agents/schedules', element: <SchedulesPage /> },
          { path: '/agents/schedules/:scheduleId', element: <SchedulesPage /> },
          { path: '/downloads', element: <DownloadsPage /> },
          { path: '/memory', element: <MemoryPage /> },
          // Live mode (docs/LIVE-MODE.md): a character to talk with while an agent session works.
          { path: '/live', element: <LivePage /> },
        ],
      },
      {
        element: <Need scope="images" />,
        children: [
          { path: '/studio', element: <Navigate to="/studio/images" replace /> },
          { path: '/studio/:kind', element: <StudioPage /> },
          { path: '/library', element: <LibraryPage /> },
        ],
      },
      // The address of the legacy avatar page (`/avatar/` on the full listener); the same experience as Studio, Avatar.
      { element: <Need scope="avatar" />, children: [{ path: '/avatar', element: <AvatarPage /> }] },
      {
        element: <Need scope="keys:manage" />,
        children: [
          { path: '/keys', element: <KeysPage /> },
          { path: '/keys/:keyId', element: <KeysPage /> },
        ],
      },
      // Settings is for everyone: a role sees the sections it may use (its own account at the least).
      // Workflows: each card and page checks its own scope (pages/workflows/registry.ts).
      // Drawn by the gate itself (full screen, outside the shell), like /verify-email.
      { path: '/oven', element: null },
      { path: '/workflows', element: <WorkflowsPage /> },
      { path: '/workflows/:slug', element: <WorkflowsPage /> },
      { path: '/settings', element: <SettingsPage /> },
      { path: '/settings/:section', element: <SettingsPage /> },
      { element: <Need scope="admin" />, children: [{ path: '/gallery', element: <GalleryPage /> }, { path: '/models', element: <ModelsPage /> }, { path: '/queue', element: <QueuePage /> }, { path: '/logs', element: <LogsPage /> }, { path: '/logs/:logId', element: <LogsPage /> }] },
      { path: '*', element: <NotFound /> },
    ],
  },
]);

export function App() {
  // The Appearance setting "Motion" (system, full, reduced) decides; `user` follows the OS.
  const { motionConfig } = useTheme();
  return (
    <MotionConfig reducedMotion={motionConfig}>
      <ToastProvider>
        <AuthProvider>
          <RouterProvider router={router} />
        </AuthProvider>
      </ToastProvider>
    </MotionConfig>
  );
}
