import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Checkbox, Field, Input, Meter, Segmented, Select, Slider, Spinner, Switch, Textarea } from '../src/components/core';
import { Tabs, tabPanelProps } from '../src/components/data';
import { FOCUSABLE, isTopLayer, nextByPrefix, popLayer, pushLayer, toastDuration } from '../src/components/overlays';
import { nextAnnouncement } from '../src/lib/announce';
import { contrast } from '../src/theme/color';
import { BUILT_IN_PALETTE_IDS, builtInVariants } from '../src/theme/palettes';

const html = (node: React.ReactElement): string => renderToStaticMarkup(node);
const attr = (markup: string, tag: string, name: string): string | null => new RegExp(`<${tag}\\b[^>]*\\s${name}="([^"]*)"`).exec(markup)?.[1] ?? null;
const src = (file: string): string => readFileSync(resolve(import.meta.dirname, '../src', file), 'utf8');

describe('Field wires the label, the note and the control together', () => {
  it('gives the control an id the label points at, and the hint as its description', () => {
    const out = html(<Field label="Name" hint="Shown in the list"><Input defaultValue="" /></Field>);
    const id = attr(out, 'input', 'id');
    expect(id).toBeTruthy();
    expect(attr(out, 'label', 'for')).toBe(id);
    const described = attr(out, 'input', 'aria-describedby');
    expect(described).toBeTruthy();
    expect(out).toContain(`<span class="mp-field__hint" id="${described}">Shown in the list</span>`);
    expect(attr(out, 'input', 'aria-invalid')).toBeNull();
  });

  it('marks the control invalid and describes it with the error, which is an alert', () => {
    const out = html(<Field label="Port" error="Must be a number"><Input defaultValue="x" /></Field>);
    expect(attr(out, 'input', 'aria-invalid')).toBe('true');
    expect(out).toMatch(new RegExp(`<span class="mp-field__error" role="alert" id="${attr(out, 'input', 'aria-describedby')}">Must be a number</span>`));
  });

  it('keeps an id the control already has, an explicit htmlFor, and existing descriptions', () => {
    const own = html(<Field label="A" hint="h"><Textarea id="mine" aria-describedby="other" /></Field>);
    expect(attr(own, 'label', 'for')).toBe('mine');
    expect(attr(own, 'textarea', 'id')).toBe('mine');
    expect(attr(own, 'textarea', 'aria-describedby')).toMatch(/^other \S+-note$/);
    const explicit = html(<Field label="A" htmlFor="elsewhere"><Select value="a" onChange={() => {}} options={['a']} /></Field>);
    expect(attr(explicit, 'label', 'for')).toBe('elsewhere');
    expect(attr(explicit, 'select', 'id')).toBeNull();
  });

  it('does not put aria-invalid on a wrapper, and leaves several children alone', () => {
    const wrapped = html(<Field label="A" error="bad"><div><input /></div></Field>);
    expect(attr(wrapped, 'div class="mp-field"><label[^>]*>.*?</label><div', 'aria-invalid')).toBeNull();
    expect(wrapped).not.toContain('aria-invalid');
    const many = html(<Field label="A" htmlFor="x"><input id="x" /><input id="y" /></Field>);
    expect(many).toContain('<input id="x"/><input id="y"/>');
  });
});

describe('roles and names of the controls', () => {
  it('Switch is a switch, Checkbox and Slider can be named without a visible label', () => {
    expect(html(<Switch checked onChange={() => {}} aria-label="Dark mode" />)).toMatch(/<input type="checkbox" role="switch"[^>]*aria-label="Dark mode"/);
    expect(attr(html(<Checkbox checked={false} onChange={() => {}} aria-label="Select row" />), 'input', 'aria-label')).toBe('Select row');
    const slider = html(<Slider value={3} min={0} max={10} onChange={() => {}} aria-label="Volume" format={(v) => `${v} of 10`} />);
    expect(attr(slider, 'input', 'aria-label')).toBe('Volume');
    expect(attr(slider, 'input', 'aria-valuetext')).toBe('3 of 10');
    const labelled = html(<Slider value={3} min={0} max={10} onChange={() => {}} label="Volume" aria-label="ignored" />);
    expect(attr(labelled, 'input', 'aria-label')).toBeNull();
    expect(attr(labelled, 'label', 'for')).toBe(attr(labelled, 'input', 'id'));
  });

  it('Segmented is a radio group with one tab stop', () => {
    const out = html(<Segmented aria-label="Mode" value="b" onChange={() => {}} options={[{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }, { value: 'c', label: 'C' }]} />);
    expect(out).toMatch(/role="radiogroup" aria-label="Mode"/);
    expect(out.match(/role="radio"/g)).toHaveLength(3);
    expect(out.match(/tabindex="0"/g)).toHaveLength(1);
    expect(out).toMatch(/aria-checked="true" tabindex="0"/);
  });

  it('Meter is a progressbar and Spinner a status', () => {
    expect(html(<Meter value={0.42} label="Disk" />)).toMatch(/role="progressbar" aria-label="Disk" aria-valuemin="0" aria-valuemax="100" aria-valuenow="42"/);
    expect(html(<Spinner />)).toMatch(/role="status"/);
  });
});

describe('Tabs', () => {
  const tabs = [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }] as const;
  it('is a tablist with one tab stop on the selected tab', () => {
    const out = html(<Tabs aria-label="Views" tabs={tabs} value="two" onChange={() => {}} />);
    expect(out).toMatch(/role="tablist" aria-label="Views"/);
    expect(out).toMatch(/data-tab="one" aria-selected="false" tabindex="-1"/);
    expect(out).toMatch(/data-tab="two" aria-selected="true" tabindex="0"/);
    expect(out).not.toContain('aria-controls');
  });

  it('with an id, names its tabs and points the selected one at its panel', () => {
    const out = html(<><Tabs id="v" tabs={tabs} value="two" onChange={() => {}} /><div {...tabPanelProps('v', 'two')}>panel</div></>);
    expect(out).toContain('id="v-tab-one"');
    expect(out).toMatch(/id="v-tab-two" aria-controls="v-panel-two" aria-selected="true"/);
    // aria-controls must name an element that exists: only the selected tab has a panel in the page.
    expect(out.match(/aria-controls=/g)).toHaveLength(1);
    expect(out).toContain('<div role="tabpanel" id="v-panel-two" aria-labelledby="v-tab-two" tabindex="0">panel</div>');
  });
});

describe('overlay plumbing', () => {
  it('only the newest layer is on top, whatever order they close in', () => {
    const dialog = pushLayer();
    expect(isTopLayer(dialog)).toBe(true);
    const menu = pushLayer();
    expect(isTopLayer(dialog)).toBe(false);
    expect(isTopLayer(menu)).toBe(true);
    const confirm = pushLayer();
    popLayer(menu);
    expect(isTopLayer(confirm)).toBe(true);
    popLayer(confirm);
    expect(isTopLayer(dialog)).toBe(true);
    popLayer(dialog);
    expect(isTopLayer(dialog)).toBe(false);
  });

  it('menu typeahead finds the next item by prefix and cycles on a repeated letter', () => {
    const labels = ['Open', 'Rename', 'Restore', 'Move to trash'];
    expect(nextByPrefix(labels, 'r', -1)).toBe(1);
    expect(nextByPrefix(labels, 'r', 1)).toBe(2);
    expect(nextByPrefix(labels, 'r', 2)).toBe(1);
    expect(nextByPrefix(labels, 'rr', 1)).toBe(2);
    expect(nextByPrefix(labels, 're', 0)).toBe(1);
    expect(nextByPrefix(labels, 'res', 1)).toBe(2);
    expect(nextByPrefix(labels, 'M', 0)).toBe(3);
    expect(nextByPrefix(labels, 'x', 0)).toBe(-1);
    expect(nextByPrefix([], 'a', 0)).toBe(-1);
  });

  it('danger toasts stay longer; an explicit duration (0 = until dismissed) wins', () => {
    expect(toastDuration({})).toBe(4500);
    expect(toastDuration({ tone: 'danger' })).toBe(8000);
    expect(toastDuration({ tone: 'danger', duration: 0 })).toBe(0);
  });

  it('the focus trap counts every kind of focusable element, and no hidden input', () => {
    for (const part of ['a[href]', 'button:not([disabled])', 'summary', '[contenteditable]', 'video[controls]', 'input:not([disabled]):not([type="hidden"])']) expect(FOCUSABLE).toContain(part);
  });

  it('the toast region is the one live region; only a danger toast is an alert of its own', () => {
    const code = src('components/overlays.tsx');
    expect(code).toMatch(/className="mp-toasts" role="region" aria-label="Notifications" aria-live="polite"/);
    expect(code).toContain("role={t.tone === 'danger' ? 'alert' : undefined}");
  });
});

describe('announcer', () => {
  it('collapses white space and makes a repeat differ so it is read again', () => {
    expect(nextAnnouncement('', '  Image   finished ')).toBe('Image finished');
    expect(nextAnnouncement('Image finished', 'Image finished')).toBe('Image finished ');
    expect(nextAnnouncement('Image finished ', 'Image finished')).toBe('Image finished');
    expect(nextAnnouncement('x', '')).toBe('');
  });
});

describe('focus is visible in every palette', () => {
  it('the ring colour reaches 3:1 on the page and on every surface, dark and light', () => {
    for (const id of BUILT_IN_PALETTE_IDS) {
      const variants = builtInVariants(id);
      if (!variants) throw new Error(`no variants for ${id}`);
      for (const mode of ['dark', 'light'] as const) {
        const t = variants[mode];
        for (const surface of ['bg', 'surface-1', 'surface-2', 'surface-3'] as const) {
          expect(contrast(t.focus, t[surface]), `${id} ${mode}: focus on ${surface}`).toBeGreaterThanOrEqual(3);
        }
      }
    }
  });

  it('the base stylesheet draws the ring, and text fields draw it too although they drop the outline', () => {
    expect(src('styles/base.css')).toContain(':focus-visible { outline: 2px solid var(--mp-focus); outline-offset: 2px;');
    expect(src('components/components.css')).toMatch(/\.mp-input:focus[^{]*\{[^}]*box-shadow: 0 0 0 1px var\(--mp-focus\)/);
  });
});

describe('reduced motion', () => {
  it('CSS motion stops under the OS setting and under the in-app setting', () => {
    const base = src('styles/base.css');
    expect(base).toContain('@media (prefers-reduced-motion: reduce)');
    expect(base).toContain(":root[data-mp-motion='reduce'] *,");
    const illus = src('illustrations/illustrations.css');
    expect(illus).toContain('@media (prefers-reduced-motion: reduce)');
    expect(illus).toContain(":root[data-mp-motion='reduce'] .mp-illus *");
  });

  it('components ask the setting-aware hook, not the OS-only one', () => {
    for (const file of ['motion/index.tsx', 'components/overlays.tsx', 'components/data.tsx', 'charts/QueueLanes.tsx']) {
      const code = src(file);
      expect(code, file).not.toMatch(/\buseReducedMotion\(/);
      expect(code, file).toContain('useReducedMotionConfig');
    }
  });
});
