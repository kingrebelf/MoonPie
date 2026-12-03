/** A link to a Settings section, named as the Settings page names it, so a cross-reference never goes stale (UI-39). */
import { Link } from 'react-router';
import { SETTINGS_SECTIONS } from '../app/nav';

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]['id'];

export function settingsSectionLabel(section: SettingsSectionId): string {
  return SETTINGS_SECTIONS.find((s) => s.id === section)?.label ?? section;
}

/** `Settings → GPU pool` as a link to /settings/pool. `prefix={false}`: the section's name only. */
export function SettingsLink({ section, prefix = true }: { section: SettingsSectionId; prefix?: boolean }) {
  const label = settingsSectionLabel(section);
  return (
    <Link className="set-link" to={`/settings/${section}`}>
      {prefix ? `Settings → ${label}` : label}
    </Link>
  );
}
