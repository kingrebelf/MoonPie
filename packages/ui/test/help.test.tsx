import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HELP_TIP_CLOSED, HelpBody, HelpIntro, HelpTip, RiskChip, allConfirmed, helpTipReducer, type HelpContent, type HelpTipEvent, type HelpTipState } from '../src/components/help';

const DANGER: HelpContent = {
  title: 'Allow unsandboxed',
  summary: 'Runs agent commands without a sandbox.',
  details: 'Without `bwrap` commands run as the server user.',
  when: 'Never on a shared machine.',
  risk: 'danger',
  risks: ['Every file of the server user is readable.'],
  examples: ['An agent runs `cat ~/.ssh/id_ed25519`.', 'An agent runs `rm -rf ~`.'],
  recommended: 'Off.',
  related: [{ label: 'Backend', setting: 'agents.sandbox.backend' }],
  range: { unit: 'seconds', typical: '1 to 2', low: 'low', high: 'high' },
};
const SAFE: HelpContent = { summary: 's', details: 'd', when: 'w', risk: 'safe', recommended: 'r' };
const html = (node: React.ReactElement): string => renderToStaticMarkup(node);
const run = (events: HelpTipEvent[], from: HelpTipState = HELP_TIP_CLOSED): HelpTipState => events.reduce(helpTipReducer, from);

describe('the help popover opens and closes like a tooltip that can be pinned', () => {
  it('opens on hover and closes when the pointer leaves', () => {
    expect(run(['hover'])).toEqual({ open: true, pinned: false });
    expect(run(['hover', 'leave'])).toEqual(HELP_TIP_CLOSED);
  });
  it('opens on keyboard focus and closes on blur', () => {
    expect(run(['focus'])).toEqual({ open: true, pinned: false });
    expect(run(['focus', 'blur'])).toEqual(HELP_TIP_CLOSED);
  });
  it('a click or tap pins it: leaving does not close it, a second click does', () => {
    expect(run(['click'])).toEqual({ open: true, pinned: true });
    expect(run(['click', 'leave', 'blur'])).toEqual({ open: true, pinned: true });
    expect(run(['click', 'click'])).toEqual(HELP_TIP_CLOSED);
    // Hovering first, then clicking, pins it rather than closing it.
    expect(run(['hover', 'click'])).toEqual({ open: true, pinned: true });
  });
  it('Escape and a click outside always close it', () => {
    expect(run(['click', 'escape'])).toEqual(HELP_TIP_CLOSED);
    expect(run(['hover', 'escape'])).toEqual(HELP_TIP_CLOSED);
    expect(run(['click', 'outside'])).toEqual(HELP_TIP_CLOSED);
  });
});

describe('help markup', () => {
  it('names the info button after the setting and keeps it out of the label text', () => {
    const out = html(<HelpTip help={DANGER} label="Allow unsandboxed" testId="t" />);
    expect(out).toMatch(/<button[^>]*aria-label="About Allow unsandboxed"/);
    expect(out).toMatch(/aria-expanded="false"/);
    expect(out).toContain('data-risk="danger"');
    expect(out).toContain('>Danger<');
  });
  it('underlines the label and still names the button', () => {
    const out = html(<HelpTip help={SAFE} label="Tick" chip>Tick interval</HelpTip>);
    expect(out).toContain('<span class="mp-helplabel__text">Tick interval</span>');
    expect(out).not.toContain('data-risk');
  });
  it('shows no chip for a safe setting, a caution chip and a danger chip otherwise', () => {
    expect(html(<RiskChip risk="safe" />)).toBe('');
    expect(html(<RiskChip risk="caution" />)).toContain('Caution');
    expect(html(<RiskChip risk="danger" />)).toContain('mp-badge--danger');
  });
  it('draws the full text: when, risks, examples, recommended, values, related', () => {
    const out = html(<HelpBody help={DANGER} renderLink={(l) => <a href="#x">{l.label}</a>} />);
    for (const text of ['When to change it', 'Every file of the server user is readable.', 'rm -rf ~', 'Recommended', 'Very high', '<a href="#x">Backend</a>']) expect(out).toContain(text);
    expect(out).toContain('<code>bwrap</code>');
    // The preview shows only the first example and no values or links.
    const short = html(<HelpBody help={DANGER} full={false} />);
    expect(short).toContain('cat ~/.ssh/id_ed25519');
    expect(short).not.toContain('rm -rf ~');
    expect(short).not.toContain('Very high');
  });
  it('says a safe setting carries no risk', () => {
    expect(html(<HelpBody help={SAFE} />)).toContain('No security or data risk');
  });
  it('closes the section overview by default', () => {
    const out = html(<HelpIntro intro="What this is." points={['One']} />);
    expect(out).toMatch(/^<details class="mp-helpintro"/);
    expect(out).not.toContain(' open');
    expect(out).toContain('What do these mean?');
  });
});

describe('the danger confirmation', () => {
  const items = [{ id: 'a', label: 'A: on', help: DANGER }, { id: 'b', label: 'B: on', help: DANGER }];
  it('needs every box ticked', () => {
    expect(allConfirmed(items, new Set())).toBe(false);
    expect(allConfirmed(items, new Set(['a']))).toBe(false);
    expect(allConfirmed(items, new Set(['a', 'b']))).toBe(true);
    expect(allConfirmed([], new Set())).toBe(false);
  });
});
