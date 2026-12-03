/**
 * The settings help registry (@moonpie/shared `help/`) in the web UI: the info button with its popover for one
 * setting or hand-built control, and how its related links are drawn. Every page uses these, so the words are the
 * same on the settings forms, the API key page, the agents pages and the confirmation dialogs.
 */
import { Link } from 'react-router';
import { HelpLabel, HelpTip, type HelpLinkData } from '@moonpie/ui';
import { helpFor, helpKeyFor, helpSection } from '@moonpie/shared/help';

/** Where a related link leads: another setting's section (with `?setting=` to scroll to it), a page, or a doc file. */
export function renderHelpLink(link: HelpLinkData) {
  if (link.page) return <Link className="set-link" to={link.page}>{link.label}</Link>;
  if (link.setting) {
    const section = helpSection(link.setting);
    if (section === 'keys') return <Link className="set-link" to="/keys">{link.label}</Link>;
    if (section) return <Link className="set-link" to={`/settings/${section}?setting=${encodeURIComponent(link.setting)}`}>{link.label}</Link>;
    return <span>{link.label}</span>;
  }
  // The guides live in the docs/ folder of the Moon-Pie checkout; the server does not serve them.
  return <span>{link.label} <span className="mp-muted mp-mono">({link.doc})</span></span>;
}

export interface SettingTipProps {
  /** Config path (`['agents', 'allow_unsandboxed']`) or registry key (`ui.keys.scopes.admin`). */
  path: readonly (string | number)[] | string;
  /** The setting's name as the page shows it. */
  label: string;
  chip?: boolean;
  className?: string;
}

/** The info button for a setting, or nothing when the registry has no entry. */
export function SettingTip({ path, label, chip, className }: SettingTipProps) {
  const help = helpFor(path);
  const key = helpKeyFor(path);
  if (!help || !key) return null;
  return <HelpTip help={help} label={label} renderLink={renderHelpLink} chip={chip} className={className} testId={`help-${key}`} />;
}

/** A label with a dotted underline and the info button, or the plain label when there is no entry. */
export function SettingLabel({ path, label, children, chip }: SettingTipProps & { children?: React.ReactNode }) {
  const help = helpFor(path);
  const key = helpKeyFor(path);
  if (!help || !key) return <>{children ?? label}</>;
  return <HelpLabel help={help} label={label} renderLink={renderHelpLink} chip={chip} testId={`help-${key}`}>{children ?? label}</HelpLabel>;
}
