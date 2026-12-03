import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { AnimatePresence, motion } from 'motion/react';
import { Apple, ArrowRight, Check, Download, FileBox, History, KeyRound, MonitorSmartphone, PlugZap, ShieldCheck, Sparkles, SquareTerminal } from 'lucide-react';
import {
  Badge, Button, Callout, Card, DownloadRocket, EmptyState, ErrorCrumbs, IconAgent, IconTile, SectionHeader, type AccentTone, IconFleet, IconKey, IconProject, IconShield, IconTunnel, Reveal, Skeleton,
  Stagger, StaggerItem, Tabs, formatBytes, formatDate,
} from '@moonpie/ui';
import { CodeBlock, CopyButton } from '@moonpie/ui/markdown';
import { ApiError, api, useQuery } from '../../api';
import type { DownloadArtifact } from '../../api';
import { useAuth } from '../../app/auth';
import { AddressQr } from '../../components/AddressQr';
import { Page } from '../../components/Page';
import { ArchPicker, archChoices, compareVersions, newestVersion } from './arch';
import './downloads.css';

type Platform = 'linux' | 'windows' | 'macos' | 'mobile' | 'unknown';
type Arch = 'x64' | 'arm64' | null;
type Glyph = 'windows' | 'package' | 'app';

/** Best guess from the browser. Client hints first (they survive frozen user-agent strings), then the UA string. */
function detectPlatform(): Platform {
  if (typeof navigator === 'undefined') return 'unknown';
  const hints = (navigator as Navigator & { userAgentData?: { platform?: string; mobile?: boolean } }).userAgentData;
  const ua = navigator.userAgent;
  if (hints?.mobile || /Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return 'mobile';
  const p = `${hints?.platform ?? ''} ${ua}`;
  if (/Windows|Win32|Win64/i.test(p)) return 'windows';
  if (/Mac OS|Macintosh|macOS/i.test(p)) return 'macos';
  if (/Linux|X11|CrOS/i.test(p)) return 'linux';
  return 'unknown';
}

/** CPU of this computer when the browser says (Chromium client hints; Apple GPU names in WebGL), else null. */
async function detectArch(): Promise<Arch> {
  if (typeof navigator === 'undefined') return null;
  const hints = (navigator as Navigator & { userAgentData?: { getHighEntropyValues?: (keys: string[]) => Promise<{ architecture?: string; bitness?: string }> } }).userAgentData;
  try {
    const values = await hints?.getHighEntropyValues?.(['architecture', 'bitness']);
    if (values?.architecture === 'arm') return 'arm64';
    if (values?.architecture === 'x86') return 'x64';
  } catch {
    // not offered
  }
  if (/aarch64|arm64/i.test(navigator.userAgent)) return 'arm64';
  try {
    // Safari and Firefox on a Mac do not say; an Apple GPU means Apple silicon.
    const gl = document.createElement('canvas').getContext('webgl');
    const info = gl?.getExtension('WEBGL_debug_renderer_info');
    const renderer = info && gl ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : '';
    if (/Apple M\d|Apple GPU/i.test(renderer)) return 'arm64';
    if (/Intel|AMD|Radeon/i.test(renderer)) return 'x64';
  } catch {
    // no WebGL
  }
  return null;
}

/** Debian and Ubuntu (and their family) take the .deb; any other Linux the AppImage. Firefox on Ubuntu says so in its UA. */
const debianFamily = (): boolean => typeof navigator !== 'undefined' && /Ubuntu|Debian|Mint|Pop!_OS|elementary/i.test(navigator.userAgent);

/**
 * The file to lead with on this computer: Windows → the installer (setup.exe, not the portable exe), macOS → the dmg
 * for this CPU, Ubuntu / Debian → the .deb, other Linux → the AppImage. The newest version first (the server keeps the
 * previous one too, for a rollback), but never a build for another CPU when one for this CPU exists. Exported for
 * the tests.
 */
export function recommend(list: DownloadArtifact[], platform: Platform, arch: Arch, debian: boolean): DownloadArtifact | undefined {
  const mine = list.filter((a) => a.platform === platform);
  const newest = newestVersion(mine);
  const score = (a: DownloadArtifact): number => {
    let s = 0;
    if (newest && a.version === newest) s += 30;
    if (platform === 'windows') s += a.variant === 'installer' || a.format === 'msi' ? 40 : a.variant === 'portable' ? 10 : a.format === 'exe' ? 30 : 0;
    if (platform === 'macos') s += a.format === 'dmg' ? 40 : a.format === 'zip' ? 10 : 0;
    if (platform === 'linux') s += debian ? (a.format === 'deb' ? 40 : a.format === 'AppImage' ? 30 : 5) : a.format === 'AppImage' ? 40 : a.format === 'deb' ? 20 : 10;
    if (a.arch === 'universal') s += 15;
    else if (arch && a.arch === arch) s += 60;
    else if (!arch && a.arch === (platform === 'macos' ? 'arm64' : 'x64')) s += 10;
    return s;
  };
  return [...mine].sort((a, b) => score(b) - score(a))[0];
}

/** Mac builds have to be made on a Mac; until one is published, the page says so instead of showing broken links. */
const MAC_LATER = 'Mac builds are not published yet: they have to be built on a Mac, and none is set up for it. Windows and Linux builds are below.';

/** The desktop app opens this link and fills in the server address (it never connects or saves by itself). */
export const connectLink = (origin: string): string => `moonpie://connect?server=${encodeURIComponent(origin)}`;

const PLATFORM_LABEL: Record<NonNullable<DownloadArtifact['platform']> | 'other', string> = { linux: 'Linux', windows: 'Windows', macos: 'macOS', other: 'Other files' };

/** What a package format is, in a line. Formats the server reports that are not here get a plain "file" line. */
const FORMAT_INFO: Record<string, { title: string; blurb: string; glyph: Glyph }> = {
  AppImage: { title: 'AppImage', blurb: 'One file, any distribution. No install, no root.', glyph: 'app' },
  deb: { title: 'Debian package', blurb: 'For Debian, Ubuntu and Mint. Installs system-wide with a menu entry.', glyph: 'package' },
  rpm: { title: 'RPM package', blurb: 'For Fedora, openSUSE and RHEL. Installs system-wide with a menu entry.', glyph: 'package' },
  exe: { title: 'Windows installer', blurb: 'A standard installer with a Start menu entry. Updates itself.', glyph: 'windows' },
  msi: { title: 'Windows installer (MSI)', blurb: 'For managed installs and group policy.', glyph: 'windows' },
  dmg: { title: 'macOS disk image', blurb: 'Open it and drag the app to Applications.', glyph: 'app' },
};
const PORTABLE = { title: 'Windows portable', blurb: 'One .exe that runs without installing. Does not update itself.', glyph: 'windows' as Glyph };
const MAC_ZIP = { title: 'macOS app (zip)', blurb: 'The app itself, zipped: unpack it into Applications.', glyph: 'app' as Glyph };
const infoOf = (a: DownloadArtifact) =>
  a.variant === 'portable' ? PORTABLE : a.platform === 'macos' && a.format === 'zip' ? MAC_ZIP : FORMAT_INFO[a.format] ?? { title: `${a.format || 'File'}`, blurb: 'Published by the owner of this server.', glyph: 'package' as Glyph };
const ARCH_LABEL: Record<string, string> = { x64: 'x86-64', arm64: 'ARM64', universal: 'Intel and Apple silicon' };
const archText = (a: DownloadArtifact): string | null => (a.arch ? (a.platform === 'macos' && a.arch !== 'universal' ? (a.arch === 'arm64' ? 'Apple silicon (M1 and later)' : 'Intel') : ARCH_LABEL[a.arch] ?? a.arch) : null);

type PlatformId = NonNullable<DownloadArtifact['platform']> | 'other';
/** One accent per system, on the group heads and the icon tiles of its files. */
const PLATFORM_TONE: Record<PlatformId, AccentTone> = { linux: 'gold', windows: 'ice', macos: 'orchid', other: 'neutral' };

/** The mark of each system: four panes for Windows, a penguin for Linux, an apple for macOS. */
function PlatformGlyph({ platform, size = 18 }: { platform: PlatformId; size?: number }) {
  if (platform === 'macos') return <Apple size={size} aria-hidden />;
  if (platform === 'windows') return <KindGlyph kind="windows" size={size} />;
  if (platform === 'other') return <FileBox size={size} aria-hidden />;
  const accent = 'var(--mp-icon-accent, var(--mp-gold))';
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 3c-2.6 0-4 2.2-4 5 0 1.6-.6 2.8-1.6 4.4C5.3 14.4 4.5 16 5 18c.4 1.6 2 2.5 3.5 2.5h7c1.5 0 3.1-.9 3.5-2.5.5-2-.3-3.6-1.4-5.6C16.6 10.8 16 9.6 16 8c0-2.8-1.4-5-4-5z" />
      <path d="M9.6 12.6c-.8 1.4-1.2 2.9-.9 4.2.3 1.1 1.4 1.7 3.3 1.7s3-.6 3.3-1.7c.3-1.3-.1-2.8-.9-4.2" stroke={accent} fill={accent} fillOpacity=".25" />
      <path d="M11 9.6 12 10.5l1-.9" stroke={accent} />
      <circle cx="10.5" cy="7.5" r=".5" fill="currentColor" />
      <circle cx="13.5" cy="7.5" r=".5" fill="currentColor" />
    </svg>
  );
}

/** Small bespoke glyphs in the duotone style of the product icons: stroke in currentColor, one accent. */
function KindGlyph({ kind, size = 26 }: { kind: Glyph; size?: number }) {
  const common = { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };
  const accent = 'var(--mp-icon-accent, var(--mp-gold))';
  if (kind === 'windows') {
    return (
      <svg {...common}>
        <path d="M3.5 6.2 10.5 5v6.2h-7z" />
        <path d="M12.5 4.7 20.5 3.5v7.7h-8z" fill={accent} stroke={accent} fillOpacity=".3" />
        <path d="M3.5 12.8h7V19l-7-1.2z" />
        <path d="M12.5 12.8h8v7.7l-8-1.2z" />
      </svg>
    );
  }
  if (kind === 'package') {
    return (
      <svg {...common}>
        <path d="M12 3.2 20 7.6v8.8l-8 4.4-8-4.4V7.6z" />
        <path d="M4.4 7.8 12 12l7.6-4.2M12 12v8.6" />
        <path d="M8 5.4l8 4.4v3" stroke={accent} />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <rect x="3.5" y="4.5" width="17" height="13" rx="2.5" />
      <path d="M8.5 20.5h7M12 17.5v3" />
      <path d="M12 7.6v5M9.8 10.6l2.2 2.2 2.2-2.2" stroke={accent} />
    </svg>
  );
}

function verifySnippet(a: DownloadArtifact): { code: string; language: string } {
  if (a.platform === 'windows') {
    return { language: 'powershell', code: `(Get-FileHash .\\${a.name} -Algorithm SHA256).Hash.ToLower()\n# expect\n${a.sha256}` };
  }
  if (a.platform === 'macos') return { language: 'bash', code: `echo "${a.sha256}  ${a.name}" | shasum -a 256 --check` };
  return { language: 'bash', code: `echo "${a.sha256}  ${a.name}" | sha256sum --check` };
}

function ArtifactCard({ a, primary, previous }: { a: DownloadArtifact; primary: boolean; previous?: boolean }) {
  const [open, setOpen] = useState(false);
  const info = infoOf(a);
  const v = verifySnippet(a);
  return (
    <div className={`dl-art${primary ? ' is-primary' : ''}`} data-testid="download-artifact" data-name={a.name}>
      <div className="dl-art__top">
        <IconTile icon={<KindGlyph kind={info.glyph} />} tone={PLATFORM_TONE[a.platform ?? 'other']} size="lg" variant={primary ? 'solid' : 'soft'} className="dl-art__glyph" />
        <div className="dl-art__titles">
          <h3>{info.title}</h3>
          <span className="dl-art__sub">
            {a.platform && <PlatformGlyph platform={a.platform} size={13} />}
            {[a.platform ? PLATFORM_LABEL[a.platform] : null, archText(a)].filter(Boolean).join(' · ') || 'Platform not stated'}
          </span>
        </div>
        {primary && <Badge tone="gold" size="sm">For this computer</Badge>}
        {!primary && previous && (
          <Badge tone="neutral" size="sm" title="Kept so you can go back if the newest version gives you trouble">
            <History size={11} aria-hidden /> Previous version
          </Badge>
        )}
      </div>
      <p className="dl-art__blurb">{info.blurb}</p>
      <dl className="dl-art__facts">
        <div><dt>Version</dt><dd className="mp-num">{a.version ?? '—'}</dd></div>
        <div><dt>Size</dt><dd className="mp-num">{formatBytes(a.size_bytes)}</dd></div>
        <div><dt>Published</dt><dd className="mp-num">{formatDate(a.modified_at * 1000)}</dd></div>
        <div className="dl-art__file"><dt>File</dt><dd className="mp-mono mp-truncate" title={a.name}>{a.name}</dd></div>
      </dl>
      <div className="dl-sha">
        <span className="dl-sha__label"><ShieldCheck size={13} aria-hidden /> SHA-256</span>
        <code className="dl-sha__value" title={a.sha256}>{a.sha256.slice(0, 16)}…{a.sha256.slice(-8)}</code>
        <CopyButton className="dl-copy" text={a.sha256} label={`Copy the SHA-256 of ${a.name}`} />
      </div>
      <div className="dl-art__acts">
        <a className={`mp-btn ${primary ? 'mp-btn--gold' : 'mp-btn--outline'} dl-art__dl`} href={a.url} download={a.name}>
          <Download size={15} aria-hidden /> Download
        </a>
        <Button variant="ghost" size="sm" aria-expanded={open} onClick={() => setOpen((o) => !o)}>{open ? 'Hide check' : 'How to verify'}</Button>
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div className="dl-art__verify" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.24, ease: [0.2, 0.8, 0.2, 1] }}>
            <div className="dl-art__verify-in">
              <p>Run this next to the downloaded file. It should print {a.platform === 'windows' ? 'the same hash' : <><code>{a.name}: OK</code></>}.</p>
              <CodeBlock code={v.code} language={v.language} wrap />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function Steps({ items }: { items: { title: string; text?: ReactNode; code?: string; lang?: string }[] }) {
  return (
    <ol className="dl-steps">
      {items.map((s, i) => (
        <motion.li key={s.title} initial={{ opacity: 0, x: -8 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: 0.06 * i, duration: 0.3 }}>
          <span className="dl-steps__n mp-num" aria-hidden>{i + 1}</span>
          <div className="dl-steps__body">
            <b>{s.title}</b>
            {s.text && <p>{s.text}</p>}
            {s.code && <CodeBlock code={s.code} language={s.lang ?? 'bash'} wrap />}
          </div>
        </motion.li>
      ))}
    </ol>
  );
}

function installSteps(a: DownloadArtifact, origin: string) {
  const name = a.name;
  const last = { title: 'Connect it to this server', text: <>On first start, enter <code>{origin}</code> and paste an API key.</> };
  if (a.format === 'AppImage') {
    return [
      { title: 'Make the file executable', code: `chmod +x ~/Downloads/${name}` },
      { title: 'Run it', text: 'Double-click the file, or start it from a terminal. On Ubuntu 24.04 and newer an AppImage needs --no-sandbox; the .deb does not.', code: `~/Downloads/${name}` },
      last,
    ];
  }
  if (a.format === 'deb') return [{ title: 'Install the package', text: 'For Ubuntu and Debian. apt pulls in the few libraries it needs; run the same line again for a new version.', code: `sudo apt install ~/Downloads/${name}` }, { title: 'Start it', text: 'Find Moon-Pie in your application menu.' }, last];
  if (a.format === 'rpm') return [{ title: 'Install the package', code: `sudo dnf install ~/Downloads/${name}` }, { title: 'Start it', text: 'Find Moon-Pie Desktop in your application menu.' }, last];
  if (a.format === 'exe' || a.format === 'msi') {
    return [
      { title: 'Run the installer', text: <>Open <code>{name}</code> and follow the steps. It adds a Start menu entry.</> },
      { title: 'If SmartScreen asks', text: 'The app is not code-signed yet, so Windows warns. Choose "More info", then "Run anyway". Check the SHA-256 first if you want to be sure the file is intact.' },
      last,
    ];
  }
  if (a.format === 'dmg' || (a.platform === 'macos' && a.format === 'zip')) {
    return [
      { title: a.format === 'dmg' ? 'Open the disk image' : 'Unpack it', text: <>Open <code>{name}</code> and drag Moon-Pie to Applications.</> },
      { title: 'The first start (Gatekeeper)', text: 'The app is not notarised by Apple yet, so macOS refuses a double-click. Right-click (or Control-click) Moon-Pie in Applications, choose Open, then Open again. Or, after a refusal: System Settings → Privacy & Security → Open Anyway. Or in Terminal:', code: 'xattr -dr com.apple.quarantine /Applications/Moon-Pie.app' },
      { title: 'Computer control (optional)', text: 'If you let agents use the screen, macOS asks for Screen Recording and Accessibility for Moon-Pie (System Settings → Privacy & Security).' },
      last,
    ];
  }
  return [{ title: 'Unpack or open the file', text: <>The owner of this server published <code>{name}</code>; ask them how it is meant to be installed.</> }, last];
}

const FEATURES: { icon: ReactNode; tone: AccentTone; title: string; text: string }[] = [
  { icon: <IconAgent size={30} />, tone: 'orchid', title: 'An agent on your machine', text: 'It reads, edits and runs code in folders you pick, on your own computer, and asks before anything risky.' },
  { icon: <IconKey size={30} />, tone: 'gold', title: 'Powered by this server', text: 'Every thought runs on the models here, through one API key. Nothing goes to a cloud you do not own.' },
  { icon: <IconProject size={30} />, tone: 'ice', title: 'Environments', text: 'Keep a setup per project: working folder, allowed tools, model and permission mode, ready to reopen.' },
  { icon: <IconFleet size={30} />, tone: 'mint', title: 'Fleet board', text: 'Start a batch of agents on one task list and watch them work side by side, each in its own lane.' },
];

export default function DownloadsPage() {
  const { has } = useAuth();
  // A server built before the listing route existed answers 404: that is "nothing published", not an error.
  const q = useQuery('system-downloads', (signal) => api.system.downloads({ signal }).catch((e: unknown) => {
    if (e instanceof ApiError && e.status === 404) return { configured: false, artifacts: [] };
    throw e;
  }));
  const platform = useMemo(detectPlatform, []);
  const [detected, setDetected] = useState<Arch>(null);
  useEffect(() => void detectArch().then(setDetected), []);
  // The person's own choice of processor wins over the browser's guess.
  const [picked, setPicked] = useState<Arch>(null);
  const arch = picked ?? detected;
  const origin = typeof location === 'undefined' ? '' : location.origin;
  const list = useMemo(() => q.data?.artifacts ?? [], [q.data]);
  const primary = recommend(list, platform, arch, debianFamily());
  const choices = archChoices(list, platform);
  const newestOf = (p: string) => newestVersion(list.filter((a) => (a.platform ?? 'other') === p));
  const groups = (['windows', 'macos', 'linux', 'other'] as const)
    .map((p) => {
      const top = recommend(list, p as Platform, arch, debianFamily());
      // The recommended file first, then the newest version, then this processor's builds, then by name.
      const items = list.filter((a) => (a.platform ?? 'other') === p).sort((a, b) =>
        a === top ? -1 : b === top ? 1 : compareVersions(b.version, a.version) || (arch ? Number(b.arch === arch) - Number(a.arch === arch) : 0) || a.name.localeCompare(b.name));
      return { id: p, items, newest: newestOf(p) };
    })
    .filter((g) => g.items.length > 0)
    .sort((a, b) => (a.id === platform ? -1 : b.id === platform ? 1 : 0));
  const [tab, setTab] = useState<string | null>(null);
  const tabbed = list.find((a) => a.name === tab) ?? primary ?? list[0];
  const version = newestVersion(list);
  const admin = has('admin');
  const platforms = [...new Set(list.map((a) => a.platform).filter((p): p is NonNullable<typeof p> => p !== null))].map((p) => PLATFORM_LABEL[p]);

  return (
    <Page className="dl-page" eyebrow="Help" title="Desktop app" icon={<MonitorSmartphone size={20} />} description="Moon-Pie Desktop puts an agent on your own computer and lets this server do the thinking.">
      <Reveal>
        <section className="dl-hero" aria-labelledby="dl-hero-h">
          <div className="dl-hero__glow" aria-hidden />
          <div className="dl-hero__copy">
            <div className="dl-hero__eyebrow">
              <Badge tone="gold" dot pulse={list.length > 0}>{version ? `Version ${version}` : 'Desktop app'}</Badge>
              {platforms.length > 0 && <span>{platforms.join(' and ')}</span>}
            </div>
            <h1 id="dl-hero-h" className="mp-display">
              Your agent, <span className="mp-grad-text">on your desk</span>
            </h1>
            <p className="dl-hero__lead">
              Install the app, point it at this server, and work with an agent that lives next to your files. The models stay here; your code stays with you.
            </p>
            {q.loading ? (
              <Skeleton height={48} width={280} radius={14} />
            ) : primary ? (
              <div className="dl-hero__cta">
                <a className="mp-btn mp-btn--gold mp-btn--lg dl-hero__btn" href={primary.url} download={primary.name} data-testid="download-primary">
                  <Download size={18} aria-hidden />
                  <span>Download for {PLATFORM_LABEL[primary.platform ?? 'other']}</span>
                  <small>{infoOf(primary).title} · {formatBytes(primary.size_bytes)}</small>
                </a>
              </div>
            ) : list.length > 0 ? (
              <Callout tone="info" title={platform === 'mobile' ? 'You are on a phone or tablet' : platform === 'unknown' ? 'We could not tell which computer this is' : platform === 'macos' ? 'The Mac app is coming later' : `No build for ${PLATFORM_LABEL[platform]} on this server`} className="dl-hero__note">
                {platform === 'mobile'
                  ? 'The desktop app runs on computers. Every download is listed below so you can send a link to yourself.'
                  : platform === 'macos'
                  ? MAC_LATER
                  : 'Pick the download that fits your computer from the list below.'}
              </Callout>
            ) : null}
            {primary && primary.platform && (
              <ArchPicker
                platform={primary.platform}
                choices={choices}
                value={(arch === 'arm64' || arch === 'x64' ? arch : primary.arch === 'arm64' ? 'arm64' : 'x64')}
                detected={detected === 'arm64' || detected === 'x64' ? detected : null}
                onChange={setPicked}
              />
            )}
            {primary && (
              <a className="dl-hero__more" href="#dl-all">
                Other downloads and checksums <ArrowRight size={14} aria-hidden />
              </a>
            )}
          </div>
          <div className="dl-hero__art">
            <DownloadRocket title="A rocket carrying a parcel down to a desk" />
          </div>
        </section>
      </Reveal>

      <section className="dl-block" id="dl-all" aria-labelledby="dl-all-h">
        <SectionHeader className="dl-block__head" size="lg" icon={Download} tone="violet" id="dl-all-h" title="Downloads" subtitle="Served by this server from its own disk. Each file comes with its SHA-256 so you can check it arrived intact." />
        {q.loading ? (
          <div className="dl-arts">{[0, 1, 2].map((i) => <Skeleton key={i} height={300} radius={22} />)}</div>
        ) : q.error ? (
          <EmptyState illustration={<ErrorCrumbs />} artWidth={220} title="The download list did not load" description={q.error.message} action={<Button onClick={() => void q.refetch()}>Try again</Button>} />
        ) : list.length === 0 ? (
          <div data-testid="downloads-empty" data-configured={q.data?.configured ? 'yes' : 'no'}>
            <EmptyState
              illustration={<DownloadRocket />} artWidth={240}
              title="No desktop builds are published on this server yet"
              description={
                admin ? (
                  q.data?.configured
                    ? <>The downloads folder is set and empty. Copy the installers (AppImage, deb, exe, …) into the folder named by <code className="mp-mono">web.downloads_dir</code>; they show up here on their own, with their checksums.</>
                    : <>Set <code className="mp-mono">web.downloads_dir</code> to a folder on the server and put the installers in it. They are then served at <code className="mp-mono">/downloads/</code> and listed here.</>
                ) : 'The owner of this server can publish the installers here. Until then, ask them for the app, or build it from the Moon-Pie source.'
              }
              action={admin ? <Link to="/settings/listeners" className="mp-btn mp-btn--primary">Open the web folder settings</Link> : undefined}
            />
          </div>
        ) : (
          <>
            {groups.map((g) => (
              <div key={g.id} className="dl-group" data-testid={`downloads-${g.id}`}>
                <h3 className="dl-group__title"><IconTile icon={<PlatformGlyph platform={g.id} />} tone={PLATFORM_TONE[g.id]} size="md" />{PLATFORM_LABEL[g.id]} <Badge size="sm">{g.items.length}</Badge></h3>
                <Stagger className="dl-arts">
                  {g.items.map((a) => (
                    <StaggerItem key={a.name}><ArtifactCard a={a} primary={a === primary} previous={!!g.newest && !!a.version && a.version !== g.newest} /></StaggerItem>
                  ))}
                </Stagger>
              </div>
            ))}
            {!list.some((a) => a.platform === 'macos') && (
              <div className="dl-group" data-testid="downloads-macos-later">
                <h3 className="dl-group__title"><IconTile icon={<PlatformGlyph platform="macos" />} tone={PLATFORM_TONE.macos} size="md" variant="outline" />macOS <Badge size="sm" tone="neutral">Coming later</Badge></h3>
                <p className="dl-block__note">{MAC_LATER}</p>
              </div>
            )}
          </>
        )}
      </section>

      <section className="dl-block" aria-labelledby="dl-what-h">
        <SectionHeader className="dl-block__head" size="lg" icon={Sparkles} tone="orchid" id="dl-what-h" title="What it does" />
        <Stagger className="dl-features">
          {FEATURES.map((f) => (
            <StaggerItem key={f.title} className="dl-feature">
              <IconTile icon={f.icon} tone={f.tone} size="xl" className="dl-feature__icon" />
              <h3>{f.title}</h3>
              <p>{f.text}</p>
            </StaggerItem>
          ))}
        </Stagger>
      </section>

      <div className={list.length > 0 ? 'dl-two' : undefined}>
        {tabbed && (
          <section className="dl-block" aria-labelledby="dl-install-h">
            <SectionHeader className="dl-block__head" size="lg" icon={SquareTerminal} tone="mint" id="dl-install-h" title="Install" />
            <Card variant="glass" className="dl-install">
              <Tabs aria-label="Package" value={tabbed.name} onChange={setTab} tabs={list.map((a) => ({ id: a.name, label: `${infoOf(a).title}${a.arch === 'arm64' ? ' (ARM)' : ''}`, icon: <KindGlyph kind={infoOf(a).glyph} size={16} /> }))} />
              <div className="dl-install__body" role="tabpanel">
                <Steps key={tabbed.name} items={installSteps(tabbed, origin)} />
              </div>
            </Card>
          </section>
        )}

        <section className="dl-block" aria-labelledby="dl-connect-h">
          <SectionHeader className="dl-block__head" size="lg" icon={PlugZap} tone="gold" id="dl-connect-h" title="Connect it to this server" />
          <div className="dl-connect">
            <div className="dl-connect__glow" aria-hidden />
            <div className="dl-connect__row">
              <IconTile icon={<IconTunnel size={24} />} tone="ice" size="lg" className="dl-connect__icon" />
              <div className="dl-connect__text">
                <span className="mp-eyebrow">Server address</span>
                <code data-testid="downloads-origin">{origin}</code>
              </div>
              <CopyButton className="dl-copy" text={origin} label="Copy the server address" />
            </div>
            <div className="dl-connect__row" style={{ alignItems: 'center' }}>
              <AddressQr text={origin} size={112} label={`QR code of ${origin}`} testId="downloads-origin-qr" />
              <div className="dl-connect__text">
                <span>Installed the app already? <a href={connectLink(origin)} data-testid="downloads-connect-link">Open it with this server filled in</a>. It asks for your API key; nothing is saved until you confirm. Or scan the code to carry the address to another computer.</span>
              </div>
            </div>
            <div className="dl-connect__row">
              <IconTile icon={<IconKey size={24} />} tone="gold" size="lg" className="dl-connect__icon" />
              <div className="dl-connect__text">
                <span className="mp-eyebrow">API key</span>
                <span>Make one for the app with the <b>llm</b>, <b>agents</b> and <b>projects</b> scopes. It is shown once.</span>
              </div>
            </div>
            <ul className="dl-connect__list">
              <li><Check size={14} aria-hidden /> One key per computer, so you can revoke a lost laptop on its own.</li>
              <li><Check size={14} aria-hidden /> The key is shown once: copy it straight into the app.</li>
              <li><IconShield size={15} /> Away from home? Use this server's public address instead, if it has one.</li>
            </ul>
            {has('keys:manage') && (
              <Link to="/keys?create=1" className="mp-btn mp-btn--primary dl-connect__btn" data-testid="downloads-keys">
                <KeyRound size={15} aria-hidden /> Create a key for the app <ArrowRight size={15} aria-hidden />
              </Link>
            )}
          </div>
        </section>
      </div>
    </Page>
  );
}
