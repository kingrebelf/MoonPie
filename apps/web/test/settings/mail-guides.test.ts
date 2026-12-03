import { describe, expect, it } from 'vitest';
import { MAIL_GUIDES, MAIL_PRESETS } from '../../src/pages/settings/mail-presets';

describe('mail setup guides', () => {
  it('has one guide per preset, in the same order', () => {
    expect(MAIL_GUIDES.map((g) => g.id)).toEqual(MAIL_PRESETS.map((p) => p.id));
  });

  it('every guide ends with the Base URL, save, password and test steps', () => {
    for (const g of MAIL_GUIDES) {
      expect(g.steps.filter((s) => s.baseUrl)).toHaveLength(1);
      expect(g.steps.at(-1)?.text).toMatch(/test email/);
      expect(g.trouble.length).toBeGreaterThan(0);
    }
  });

  it('links only to https pages of the provider', () => {
    const links = MAIL_GUIDES.flatMap((g) => g.steps.flatMap((s) => (s.link ? [s.link.href] : [])));
    expect(links).toContain('https://myaccount.google.com/apppasswords');
    for (const href of links) expect(new URL(href).protocol).toBe('https:');
  });
});
