import { Bot, Code2, Globe2, ScanSearch } from 'lucide-react';
import type { ReactElement } from 'react';
import './profile-icon.css';

/** Icon and colour of a sub-agent profile: the built-ins have their own, every other profile is a robot. */
const LOOKS: Record<string, { Icon: typeof Bot; tone: string }> = {
  reviewer: { Icon: ScanSearch, tone: 'reviewer' },
  researcher: { Icon: Globe2, tone: 'researcher' },
  coder: { Icon: Code2, tone: 'coder' },
};

/** Own keys only: a profile may be called `constructor` or `tostring` without picking up Object.prototype. */
function lookOf(name: string): { Icon: typeof Bot; tone: string } {
  return Object.hasOwn(LOOKS, name) ? LOOKS[name]! : { Icon: Bot, tone: 'custom' };
}

export function ProfileIcon({ name, size = 16 }: { name: string; size?: number }): ReactElement {
  const look = lookOf(name);
  return (
    <span className="profile-icon" data-tone={look.tone} style={{ width: size + 12, height: size + 12 }} aria-hidden>
      <look.Icon size={size} />
    </span>
  );
}

/** Small pill on a sub-agent card: which profile it runs with (and its model when it has its own). */
export function ProfileBadge({ name, model }: { name: string; model?: string }): ReactElement {
  const look = lookOf(name);
  return (
    <span className="profile-badge" data-tone={look.tone} title={model ? `Profile "${name}" on ${model}` : `Profile "${name}"`} data-testid="subagent-profile">
      <look.Icon size={11} aria-hidden />
      {name}
      {model && <span className="profile-badge__model">{model}</span>}
    </span>
  );
}
