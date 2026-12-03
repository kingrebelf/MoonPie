import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// The no-flash boot script is served from public/ (the CSP forbids inline scripts); its source of truth is in the
// design system. Copy it again when this fails: cp packages/ui/src/theme/theme-boot.js apps/web/public/theme-boot.js
describe('theme-boot.js', () => {
  const web = resolve(import.meta.dirname, '..');
  it('is the same file as the one in @moonpie/ui', () => {
    expect(readFileSync(resolve(web, 'public/theme-boot.js'), 'utf8')).toBe(readFileSync(resolve(web, '../../packages/ui/src/theme/theme-boot.js'), 'utf8'));
  });
  it.each(['index.html', 'studio.html'])('%s loads it before the app bundle, as an external classic script', (file) => {
    const html = readFileSync(resolve(web, file), 'utf8');
    const boot = html.indexOf('<script src="/theme-boot.js"></script>');
    expect(boot).toBeGreaterThan(0);
    expect(boot).toBeLessThan(html.indexOf('type="module"'));
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/); // no inline scripts
  });
});
