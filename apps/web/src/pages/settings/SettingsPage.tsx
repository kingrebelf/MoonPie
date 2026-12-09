import { Suspense, lazy, useEffect, useRef, type ComponentType, type LazyExoticComponent, type ReactNode } from 'react';
import { Navigate, NavLink, useParams } from 'react-router';
import { AnimatePresence, motion } from 'motion/react';
import { Archive, Bot, Cpu, RotateCcw, MessageCircle, Boxes, Globe, FileClock, Info, ListOrdered, Mail, MemoryStick, Palette, Radio, ScrollText, ServerCog, Settings as SettingsIcon, Siren, Sparkles, Thermometer, UserRound, Users } from 'lucide-react';
import { HelpIntro, IconGpu, IconShield, IconTile, IconTunnel, SectionHeader, type AccentTone } from '@moonpie/ui';
import { SECTION_HELP } from '@moonpie/shared/help';
import { SettingsSearch, useScrollToSetting } from './HelpSearch';
import { useAuth } from '../../app/auth';
import { SETTINGS_SECTIONS, roleHas, settingsHomeFor, settingsSectionsFor } from '../../app/nav';
import { Page } from '../../components/Page';
import { SettingsDraftProvider, useSettingsDraft, type SectionId } from './draft';
import { RestartNotice, SaveBar, SavedNotice, SectionSkeleton, SectionToneContext } from './shared';
import { RestartServerButton } from './RestartServer';
import './settings.css';

interface SectionView {
  icon: ReactNode;
  /** Accent of the section: its nav tile, its header and the icon tiles of its cards (see docs/VISUAL-KIT.md). */
  tone: AccentTone;
  view: LazyExoticComponent<ComponentType>;
}

/**
 * The view of each section. Ids, labels and the scope a section needs live in `app/nav.tsx` (`SETTINGS_SECTIONS`),
 * so the nav, the command palette and this page agree. A section listed there without a view here is not shown.
 */
const VIEWS: Partial<Record<SectionId, SectionView>> = {
  account: { icon: <UserRound size={17} />, tone: 'violet', view: lazy(() => import('./sections/AccountSection')) },
  appearance: { icon: <Palette size={17} />, tone: 'rose', view: lazy(() => import('./sections/AppearanceSection')) },
  models: { icon: <Boxes size={17} />, tone: 'orchid', view: lazy(() => import('./sections/ModelsSection')) },
  pool: { icon: <IconGpu size={18} />, tone: 'mint', view: lazy(() => import('./sections/PoolSection')) },
  hardware: { icon: <Cpu size={17} />, tone: 'ice', view: lazy(() => import('./sections/HardwareSection')) },
  memory: { icon: <MemoryStick size={17} />, tone: 'ice', view: lazy(() => import('./sections/MemorySection')) },
  thermal: { icon: <Thermometer size={17} />, tone: 'gold', view: lazy(() => import('./sections/ThermalSection')) },
  generators: { icon: <Sparkles size={17} />, tone: 'rose', view: lazy(() => import('./sections/GeneratorsSection')) },
  agents: { icon: <Bot size={17} />, tone: 'orchid', view: lazy(() => import('./sections/AgentsSection')) },
  channels: { icon: <MessageCircle size={17} />, tone: 'violet', view: lazy(() => import('./sections/ChannelsSection')) },
  requests: { icon: <ListOrdered size={17} />, tone: 'gold', view: lazy(() => import('./sections/RequestsSection')) },
  users: { icon: <Users size={17} />, tone: 'gold', view: lazy(() => import('./sections/UsersSection')) },
  security: { icon: <IconShield size={18} />, tone: 'ok', view: lazy(() => import('./sections/SecuritySection')) },
  tunnel: { icon: <IconTunnel size={18} />, tone: 'ice', view: lazy(() => import('./sections/TunnelSection')) },
  network: { icon: <Globe size={17} />, tone: 'ice', view: lazy(() => import('./sections/NetworkSection')) },
  notifications: { icon: <Siren size={17} />, tone: 'rose', view: lazy(() => import('./sections/NotificationsSection')) },
  mail: { icon: <Mail size={17} />, tone: 'info', view: lazy(() => import('./sections/MailSection')) },
  listeners: { icon: <Radio size={17} />, tone: 'mint', view: lazy(() => import('./sections/ListenersSection')) },
  services: { icon: <ServerCog size={17} />, tone: 'mint', view: lazy(() => import('./sections/ServicesSection')) },
  logging: { icon: <ScrollText size={17} />, tone: 'mint', view: lazy(() => import('./sections/LoggingSection')) },
  backup: { icon: <Archive size={17} />, tone: 'gold', view: lazy(() => import('./sections/BackupSection')) },
  audit: { icon: <FileClock size={17} />, tone: 'neutral', view: lazy(() => import('./sections/AuditSection')) },
  about: { icon: <Info size={17} />, tone: 'brand', view: lazy(() => import('./sections/AboutSection')) },
};

type Meta = (typeof SETTINGS_SECTIONS)[number];

function SectionNav({ current, sections }: { current: SectionId; sections: Meta[] }) {
  const { dirtySections, restartRequired } = useSettingsDraft();
  const scroller = useRef<HTMLElement>(null);
  // Keep the active item in view in the phone scroller.
  useEffect(() => {
    const el = scroller.current?.querySelector<HTMLElement>('[aria-current="page"]');
    const box = scroller.current;
    if (el && box && box.scrollWidth > box.clientWidth) box.scrollTo({ left: el.offsetLeft - box.clientWidth / 2 + el.offsetWidth / 2, behavior: 'smooth' });
  }, [current]);
  return (
    <nav className="set-nav" aria-label="Settings sections" ref={scroller}>
      {sections.map((s) => (
        <NavLink key={s.id} to={`/settings/${s.id}`} data-testid={`settings-nav-${s.id}`} className={({ isActive }) => `set-nav__item${isActive ? ' set-nav__item--active' : ''}`}>
          {s.id === current && <motion.span layoutId="set-nav-pill" className="set-nav__pill" transition={{ type: 'spring', stiffness: 480, damping: 38 }} />}
          <IconTile icon={VIEWS[s.id]?.icon} tone={VIEWS[s.id]?.tone ?? 'neutral'} size="sm" variant={s.id === current ? 'solid' : 'soft'} className="set-nav__icon" />
          <span className="set-nav__label">{s.label}</span>
          {dirtySections.has(s.id) && <span className="set-nav__dot" role="img" title="Unsaved changes" aria-label="Unsaved changes" />}
          {s.id === 'services' && restartRequired.length > 0 && <span className="set-nav__restart" role="img" title={`Restart pending: ${restartRequired.join(', ')}`} aria-label="Restart pending" data-testid="settings-nav-restart-pending"><RotateCcw size={11} aria-hidden /></span>}
        </NavLink>
      ))}
    </nav>
  );
}

function SettingsBody({ section, sections }: { section: Meta; sections: Meta[] }) {
  const { restartRequired, enabled } = useSettingsDraft();
  const { view: View, icon, tone } = VIEWS[section.id] as SectionView;
  const overview = SECTION_HELP[section.id];
  useScrollToSetting(section.id);
  return (
    <div className="set-layout">
      <SectionNav current={section.id} sections={sections} />
      <div className="set-main">
        <SettingsSearch sections={sections} />
        {enabled && <RestartNotice sections={restartRequired} action={<RestartServerButton />} />}
        {enabled && <SavedNotice />}
        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={section.id} className="set-section" data-testid={`settings-section-${section.id}`} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.18 }}>
            <SectionHeader className="set-section__head" size="lg" icon={icon} tone={tone} title={section.label} subtitle={section.blurb} />
            {overview && <HelpIntro intro={overview.intro} points={overview.points} />}
            <SectionToneContext.Provider value={tone}>
              <Suspense fallback={<SectionSkeleton />}>
                <View />
              </Suspense>
            </SectionToneContext.Provider>
          </motion.div>
        </AnimatePresence>
        {enabled && <SaveBar />}
      </div>
    </div>
  );
}

export default function SettingsPage() {
  const { section } = useParams();
  const { role, has, scopes } = useAuth();
  // What this role can open: its own account always; read-only views with `monitor:read`; the rest with `admin`.
  const sections = settingsSectionsFor(role, scopes).filter((s) => VIEWS[s.id]);
  const def = sections.find((s) => s.id === section);
  if (!def) {
    const home = settingsHomeFor(role);
    return <Navigate to={`/settings/${sections.some((s) => s.id === home) ? home : 'account'}`} replace />;
  }
  const admin = has('admin');
  const everything = roleHas(role, 'admin', scopes);
  return (
    <Page
      title={everything ? 'Settings' : sections.length <= 2 ? 'Your account' : 'Settings'} icon={<SettingsIcon size={22} />} eyebrow="Manage"
      description={everything ? 'How this server is set up. Changes apply at once unless a card says it needs a restart.' : sections.length <= 2 ? 'Your own sign-in. The server itself is set up by the owner.' : 'Your own sign-in, and a read-only look at the server. Changing how the server is set up needs the owner.'}
    >
      {/* The config is fetched only for roles that may read it (`admin`): nobody else makes that request. */}
      <SettingsDraftProvider enabled={admin}>
        <SettingsBody section={def} sections={sections} />
      </SettingsDraftProvider>
    </Page>
  );
}
