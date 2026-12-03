/**
 * The settings help registry (@moonpie/shared `help/`) in the desktop app: the same info button and popover as the
 * web UI, with the same words. Related links are shown as text (the desktop has no route to the server's settings).
 */
import { HelpTip, type HelpLinkData } from '@moonpie/ui';
import { helpFor } from '@moonpie/shared/help';

const linkText = (link: HelpLinkData) => <span>{link.label}{link.doc ? <span className="dim"> ({link.doc})</span> : link.setting?.startsWith('ui.desktop') ? null : link.page || link.setting ? <span className="dim"> (on the server's web UI)</span> : null}</span>;

/** The info button for a registry key, or nothing when there is no entry. */
export function DesktopHelp({ helpKey, label, chip = false }: { helpKey: string; label: string; chip?: boolean }) {
  const help = helpFor(helpKey);
  if (!help) return null;
  return <HelpTip help={help} label={label} chip={chip} renderLink={linkText} testId={`help-${helpKey}`} />;
}
