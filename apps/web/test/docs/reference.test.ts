import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LICENCES, fillPlaceholders, licencesSection, slug, splitReference, studioDocsMarkdown } from '../../src/pages/docs/reference';
import { tryItCurl } from '../../src/pages/docs/tryit-curl';

const repo = new URL('../../../../', import.meta.url);
const apiMd = readFileSync(new URL('docs/API.md', repo), 'utf8');

describe('splitReference', () => {
  const sections = splitReference(apiMd, { origin: 'http://127.0.0.1:7813' });

  it('turns docs/API.md into sections with unique ids', () => {
    expect(sections.length).toBeGreaterThan(5);
    expect(new Set(sections.map((s) => s.id)).size).toBe(sections.length);
    for (const s of sections) {
      expect(s.id, s.title).toMatch(/^[a-z0-9-]+$/);
      expect(s.markdown.length, s.id).toBeGreaterThan(0);
    }
  });

  it('keeps every heading of the file as a section or a sub-heading', () => {
    let fenced = false;
    const h2: string[] = [];
    for (const line of apiMd.split('\n')) {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
      const m = fenced ? null : /^##\s+(.+?)\s*$/.exec(line);
      if (m) h2.push(m[1] ?? '');
    }
    expect(sections.filter((s) => s.title !== 'Overview').map((s) => s.title)).toEqual(h2.map((t) => t.replace(/`/g, '')));
    // a `###` of the file is a `##` inside its section; nothing deeper than `###` starts a line outside code
    expect(sections.some((s) => /^## /m.test(s.markdown))).toBe(true);
  });

  it('puts the real origin where the file sets the example base URL', () => {
    const all = sections.map((s) => s.markdown).join('\n');
    expect(all).toContain('export MOONPIE_URL=http://127.0.0.1:7813');
    expect(all).not.toMatch(/export MOONPIE_URL=http:\/\/127\.0\.0\.1:7700/);
  });

  it('drops the hand-written contents list: the page draws its own', () => {
    expect(sections[0]?.title).toBe('Overview');
    expect(sections[0]?.markdown).not.toContain('Contents:');
  });

  it('tolerates any content', () => {
    expect(splitReference('', { origin: '' })).toEqual([]);
    expect(splitReference('just a line', { origin: 'http://x' })).toEqual([{ id: 'overview', title: 'Overview', markdown: 'just a line' }]);
    const odd = splitReference('# T\n\n## A\ntext\n```\n## not a heading\n```\n### Sub\n#### Deep\n## A\nagain', { origin: '' });
    expect(odd.map((s) => s.id)).toEqual(['a', 'a-2']);
    expect(odd[0]?.markdown).toBe('text\n```\n## not a heading\n```\n## Sub\n### Deep');
  });

  it('fills {{base_url}} style placeholders', () => {
    expect(fillPlaceholders('curl {{base_url}}/v1/models and {{ origin }}/health', 'https://pie.example')).toBe('curl https://pie.example/v1/models and https://pie.example/health');
    expect(fillPlaceholders('export MOONPIE_URL="http://localhost:7700"', 'https://pie.example')).toBe('export MOONPIE_URL="https://pie.example"');
    expect(fillPlaceholders('{{base_url}}', '')).toBe('{{base_url}}');
  });

  it('slugs headings the way the in-page links of the file expect', () => {
    expect(slug('Auth, users and keys')).toBe('auth-users-and-keys');
    expect(slug('Messages (Anthropic)')).toBe('messages-anthropic');
    expect(slug('`X-MoonPie` headers')).toBe('x-moonpie-headers');
    const ids = new Set(sections.map((s) => s.id));
    const links = [...(apiMd.split('\n## ')[0] ?? '').matchAll(/\]\(#([a-z0-9-]+)\)/g)].map((m) => m[1] ?? '');
    expect(links.length).toBeGreaterThan(5);
    const subs = new Set(sections.flatMap((s) => [...s.markdown.matchAll(/^#{2,3} (.+)$/gm)].map((m) => slug(m[1] ?? ''))));
    for (const l of links) expect(ids.has(l) || subs.has(l), l).toBe(true);
  });
});

describe('models and licences', () => {
  it('quotes the license field of each worker manifest word for word', () => {
    for (const row of LICENCES) {
      const manifest = JSON.parse(readFileSync(new URL(`workers/${row.worker}/manifest.json`, repo), 'utf8')) as { license?: string };
      expect(row.licence, row.worker).toBe(manifest.license);
    }
  });

  it('covers every worker that states a licence', () => {
    const withLicence = readdirSync(new URL('workers/', repo), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .filter((name) => {
        try {
          return typeof (JSON.parse(readFileSync(new URL(`workers/${name}/manifest.json`, repo), 'utf8')) as { license?: unknown }).license === 'string';
        } catch {
          return false;
        }
      });
    expect(LICENCES.map((r) => r.worker).sort()).toEqual(withLicence.sort());
  });

  it('renders as a Markdown table that names its source', () => {
    const s = licencesSection();
    expect(s.id).toBe('models-and-licences');
    expect(s.markdown).toContain('| FLUX.2 Klein 4B | Images | Apache-2.0 | `workers/image` |');
    expect(s.markdown).toContain('manifest.json');
    expect(s.markdown.split('\n').filter((l) => l.startsWith('| ')).length).toBe(LICENCES.length + 1);
  });
});

describe('studio docs', () => {
  it('links each legacy listener and is empty without one', () => {
    expect(studioDocsMarkdown([])).toBe('');
    const md = studioDocsMarkdown([{ profile: 'studio:images', url: 'http://127.0.0.1:7722', loopback: true }, { profile: 'studio:3d', url: 'http://10.0.0.5:7723', loopback: false }]);
    expect(md).toContain('| Image Studio | `studio:images` | [http://127.0.0.1:7722/docs](http://127.0.0.1:7722/docs) (this machine only) |');
    expect(md).toContain('| 3D Studio | `studio:3d` | [http://10.0.0.5:7723/docs](http://10.0.0.5:7723/docs) |');
  });
});

describe('tryItCurl', () => {
  it('writes the same call with a key from the environment', () => {
    expect(tryItCurl({ method: 'GET', path: '/v1/jobs', scope: 'images' }, 'http://127.0.0.1:7813', 'limit=3', '', false)).toBe('curl -s "http://127.0.0.1:7813/v1/jobs?limit=3" \\\n  -H "Authorization: Bearer $MOONPIE_API_KEY"');
    expect(tryItCurl({ method: 'GET', path: '/health', scope: null }, 'http://x', '', '', false)).toBe('curl -s "http://x/health"');
    const post = tryItCurl({ method: 'POST', path: '/v1/chat/completions', scope: 'llm', canStream: true }, 'http://x', '', '{\n  "model": "m",\n  "messages": [{"role":"user","content":"it\'s"}]\n}', true);
    expect(post).toContain('curl -sN "http://x/v1/chat/completions"');
    expect(post).toContain(`-d '{"model":"m","messages":[{"role":"user","content":"it'\\''s"}],"stream":true}'`);
  });
});
