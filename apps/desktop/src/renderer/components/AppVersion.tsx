/**
 * Settings → Updates and Settings → Diagnostics → About: the app's version at a glance (the logo, the version, where
 * the update check stands) and the versions it is built on. Visual only: the controls stay in Settings.tsx.
 */
import type { ReactNode } from 'react';
import { CircleCheck, CircleDashed, CircleX, Cpu, Globe, Hexagon, LoaderCircle, Monitor, RotateCw, Sparkles, type LucideIcon } from 'lucide-react';
import { Card, Decor, IconTile, Logo, type AccentTone } from '@moonpie/ui';
import { formatRelativeTime } from '@moonpie/ui/format';
import type { AppInfo, UpdateStatus } from '../../shared/types';
import './app-version.css';

const STATE: Record<string, { icon: LucideIcon; tone: AccentTone; text: string }> = {
  disabled: { icon: CircleDashed, tone: 'neutral', text: 'Updates are off' },
  idle: { icon: CircleDashed, tone: 'neutral', text: 'Not checked yet' },
  checking: { icon: LoaderCircle, tone: 'info', text: 'Checking for a new version' },
  available: { icon: Sparkles, tone: 'gold', text: 'A new version is out' },
  'not-available': { icon: CircleCheck, tone: 'ok', text: 'You have the latest version' },
  'no-feed': { icon: CircleDashed, tone: 'neutral', text: 'No updates published yet' },
  downloading: { icon: LoaderCircle, tone: 'info', text: 'Downloading the new version' },
  downloaded: { icon: RotateCw, tone: 'gold', text: 'Ready: installs when the app restarts' },
  error: { icon: CircleX, tone: 'danger', text: 'The last check failed' },
};

/** The head of Settings → Updates: logo, version and the state of the update check. */
export function VersionHero({ app, status, state }: { app: AppInfo; status: UpdateStatus | null; state: string }) {
  const v = STATE[state] ?? STATE.idle!;
  const next = status?.version && (state === 'available' || state === 'downloading' || state === 'downloaded') ? status.version : null;
  return (
    <Card pad variant="flat" className="appver mp-decor-host" data-testid="updates-hero">
      <Decor variant="moon" placement="top-right" size={130} opacity={0.5} tone="gold" />
      <Logo size={52} state={state === 'checking' || state === 'downloading' ? 'loading' : 'idle'} title="" />
      <div className="appver__main">
        <div className="appver__name">
          Moon-Pie <span className="mp-num">{app.version}</span>
          {next && <span className="appver__next mp-num">→ {next}</span>}
        </div>
        <div className="appver__state" data-tone={v.tone}>
          <IconTile icon={<v.icon size={13} className={v.icon === LoaderCircle ? 'mp-spin-soft' : undefined} />} tone={v.tone} size="xs" round />
          <span>
            {v.text}
            {state === 'downloading' && status?.percent !== undefined ? ` · ${status.percent}%` : ''}
          </span>
          {status?.checkedAt ? <span className="muted"> · checked {formatRelativeTime(status.checkedAt)}</span> : null}
        </div>
      </div>
    </Card>
  );
}

const ABOUT_ROWS: { label: string; icon: LucideIcon; tone: AccentTone; value: (a: AppInfo) => ReactNode }[] = [
  { label: 'Electron', icon: Hexagon, tone: 'ice', value: (a) => a.electron },
  { label: 'Chromium', icon: Globe, tone: 'info', value: (a) => a.chrome },
  { label: 'Node.js', icon: Cpu, tone: 'mint', value: (a) => a.node },
  { label: 'System', icon: Monitor, tone: 'neutral', value: (a) => `${a.platform} ${a.arch}` },
];

/** Settings → Diagnostics → About: the versions, one tile each. */
export function AboutVersions({ app }: { app: AppInfo }) {
  return (
    <Card pad variant="flat">
      <dl className="appabout" data-testid="about-versions">
        <div className="appabout__row appabout__row--main">
          <dt>
            <Logo size={26} state="still" title="" /> Moon-Pie
          </dt>
          <dd className="mono">
            {app.version}
            {app.packaged ? '' : ' (development build)'}
          </dd>
        </div>
        {ABOUT_ROWS.map((r) => (
          <div key={r.label} className="appabout__row">
            <dt>
              <IconTile icon={r.icon} tone={r.tone} size="sm" /> {r.label}
            </dt>
            <dd className="mono">{r.value(app)}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}
