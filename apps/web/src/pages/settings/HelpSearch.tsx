/**
 * The search box of the settings page: finds settings by name AND by what their help says ("internet", "bubblewrap",
 * "password"), and leads to the section with the setting highlighted.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { Search, X } from 'lucide-react';
import { RiskChip } from '@moonpie/ui';
import { helpSection, searchHelp, type HelpHit } from '@moonpie/shared/help';
import { labelOf } from './schema';

/** "agents.sandbox.default_network" → "Sandbox › Default network"; `ui.keys.scopes.admin` → its title. */
export function hitLabel(hit: Pick<HelpHit, 'key' | 'help'>): string {
  if (hit.help.title) return hit.help.title;
  const parts = hit.key.split('.').filter((p) => p !== '*' && p !== 'settings' && p !== 'ui');
  return parts.slice(-2).map((p) => labelOf(p)).join(' › ');
}

export function SettingsSearch({ sections }: { sections: readonly { id: string; label: string }[] }) {
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const navigate = useNavigate();
  const listId = useId();
  const allowed = useMemo(() => new Set(sections.map((s) => s.id)), [sections]);
  const names = useMemo(() => Object.fromEntries(sections.map((s) => [s.id, s.label])), [sections]);
  const hits = useMemo(
    () => searchHelp(q, undefined, 60).filter((h) => { const s = helpSection(h.key); return s === 'keys' || (s !== null && allowed.has(s)); }).slice(0, 12),
    [q, allowed],
  );
  useEffect(() => setActive(0), [q]);
  const go = (hit: HelpHit) => {
    const section = helpSection(hit.key);
    setQ('');
    navigate(section === 'keys' ? '/keys' : `/settings/${section}?setting=${encodeURIComponent(hit.key)}`);
  };
  return (
    <div className="set-search" role="search">
      <label className="set-search__box">
        <Search size={15} aria-hidden />
        <input
          type="search" value={q} placeholder="Search settings and what they do" aria-label="Search settings" data-testid="settings-search"
          role="combobox" aria-expanded={hits.length > 0} aria-controls={listId} aria-autocomplete="list" aria-activedescendant={hits.length ? `${listId}-${active}` : undefined}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(hits.length - 1, a + 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(0, a - 1)); }
            else if (e.key === 'Enter' && hits[active]) { e.preventDefault(); go(hits[active]); }
            else if (e.key === 'Escape') setQ('');
          }}
        />
        {q && <button type="button" className="set-search__clear" aria-label="Clear the search" onClick={() => setQ('')}><X size={14} /></button>}
      </label>
      {q.trim() && (
        <ul className="set-search__list" id={listId} role="listbox" aria-label="Matching settings" data-testid="settings-search-results">
          {hits.length === 0 && <li className="set-search__none" role="option" aria-selected={false} aria-disabled>No setting matches “{q}”.</li>}
          {hits.map((hit, i) => {
            const section = helpSection(hit.key) ?? '';
            return (
              <li key={hit.key} id={`${listId}-${i}`} role="option" aria-selected={i === active} className="set-search__hit" data-key={hit.key} onMouseEnter={() => setActive(i)} onMouseDown={(e) => { e.preventDefault(); go(hit); }}>
                <span className="set-search__name">{hitLabel(hit)} <RiskChip risk={hit.help.risk} /></span>
                <span className="set-search__where">{section === 'keys' ? 'API keys' : names[section] ?? section}</span>
                <span className="set-search__sum">{hit.help.summary.replace(/`/g, '')}</span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** After a search hit or a related link: scroll to `?setting=<key>` once the section has drawn it, and flash it. */
export function useScrollToSetting(section: string) {
  const { search } = useLocation();
  const done = useRef('');
  useEffect(() => {
    const key = new URLSearchParams(search).get('setting');
    if (!key || done.current === `${section}:${key}`) return;
    let tries = 0;
    const timer = window.setInterval(() => {
      const el = document.querySelector<HTMLElement>(`[data-help-key="${CSS.escape(key)}"]`) ?? document.querySelector<HTMLElement>(`[data-testid="help-${CSS.escape(key)}"]`);
      if (el || ++tries > 30) window.clearInterval(timer);
      if (!el) return;
      done.current = `${section}:${key}`;
      const target = el.closest<HTMLElement>('.set-field, .set-group, .set-row, li') ?? el;
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      target.classList.add('set-flash');
      window.setTimeout(() => target.classList.remove('set-flash'), 2200);
    }, 120);
    return () => window.clearInterval(timer);
  }, [search, section]);
}
