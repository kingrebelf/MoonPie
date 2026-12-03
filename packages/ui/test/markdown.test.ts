import { describe, expect, it } from 'vitest';
import {
  decodeEntities, diffStats, fenceState, healPartial, isExternalHref, languageLabel, parseDiff, resolveLanguage,
  sanitizeHref, sanitizeSrc, splitBlocks,
} from '../src/markdown/util';

describe('sanitizeHref without relative links (SEC-34)', () => {
  it('drops scheme-less links but keeps fragments and absolute ones', () => {
    expect(sanitizeHref('foo.html', { relative: false })).toBeNull();
    expect(sanitizeHref('/settings', { relative: false })).toBeNull();
    expect(sanitizeHref('?x=1', { relative: false })).toBeNull();
    expect(sanitizeHref('#section', { relative: false })).toBe('#section');
    expect(sanitizeHref('https://example.com/', { relative: false })).toBe('https://example.com/');
    expect(sanitizeHref('foo.html')).toBe('foo.html');
  });
});

describe('sanitizeHref', () => {
  it('allows http, https, mailto and relative URLs', () => {
    expect(sanitizeHref('https://example.com/a?b=1#c')).toBe('https://example.com/a?b=1#c');
    expect(sanitizeHref('HTTP://EXAMPLE.COM')).toBe('HTTP://EXAMPLE.COM');
    expect(sanitizeHref('mailto:owner@example.com')).toBe('mailto:owner@example.com');
    expect(sanitizeHref('/docs/api')).toBe('/docs/api');
    expect(sanitizeHref('./x.md')).toBe('./x.md');
    expect(sanitizeHref('#section')).toBe('#section');
    expect(sanitizeHref('?range=24h')).toBe('?range=24h');
    expect(sanitizeHref('docs/page:with-colon')).toBe('docs/page:with-colon'); // a colon after a slash is not a scheme
    expect(sanitizeHref('page:with-colon')).toBe(null); // reads as a scheme: refused, not guessed at
  });

  it('refuses script-capable and unknown schemes', () => {
    expect(sanitizeHref('javascript:alert(1)')).toBe(null);
    expect(sanitizeHref('JaVaScRiPt:alert(1)')).toBe(null);
    expect(sanitizeHref(' javascript:alert(1)')).toBe(null);
    expect(sanitizeHref('java\nscript:alert(1)')).toBe(null);
    expect(sanitizeHref('java\tscript:alert(1)')).toBe(null);
    expect(sanitizeHref('\u0001javascript:alert(1)')).toBe(null);
    expect(sanitizeHref('data:text/html,<script>alert(1)</script>')).toBe(null);
    expect(sanitizeHref('vbscript:msgbox(1)')).toBe(null);
    expect(sanitizeHref('file:///etc/passwd')).toBe(null);
    expect(sanitizeHref('//evil.example.com/x')).toBe(null);
  });

  it('handles empty input', () => {
    expect(sanitizeHref('')).toBe(null);
    expect(sanitizeHref(null)).toBe(null);
    expect(sanitizeHref(undefined)).toBe(null);
    expect(sanitizeHref('   ')).toBe(null);
  });

  it('classifies external links', () => {
    expect(isExternalHref('https://example.com')).toBe(true);
    expect(isExternalHref('mailto:a@example.com')).toBe(true);
    expect(isExternalHref('/monitor')).toBe(false);
    expect(isExternalHref('#x')).toBe(false);
  });
});

describe('sanitizeSrc', () => {
  it('allows inline images and blobs but not other data URLs', () => {
    expect(sanitizeSrc('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA');
    expect(sanitizeSrc('data:image/svg+xml,%3Csvg/%3E')).toBe('data:image/svg+xml,%3Csvg/%3E');
    expect(sanitizeSrc('blob:http://localhost/abc')).toBe('blob:http://localhost/abc');
    expect(sanitizeSrc('data:text/html,hi')).toBe(null);
    expect(sanitizeSrc('javascript:alert(1)')).toBe(null);
    expect(sanitizeSrc('mailto:a@example.com')).toBe(null);
    expect(sanitizeSrc('/v1/jobs/img_1/result')).toBe('/v1/jobs/img_1/result');
  });
});

describe('resolveLanguage', () => {
  it('resolves aliases to registered grammars', () => {
    expect(resolveLanguage('ts')).toBe('typescript');
    expect(resolveLanguage('TypeScript')).toBe('typescript');
    expect(resolveLanguage('tsx')).toBe('tsx');
    expect(resolveLanguage('js')).toBe('javascript');
    expect(resolveLanguage('sh')).toBe('bash');
    expect(resolveLanguage('shell')).toBe('bash');
    expect(resolveLanguage('zsh')).toBe('bash');
    expect(resolveLanguage('py')).toBe('python');
    expect(resolveLanguage('yml')).toBe('yaml');
    expect(resolveLanguage('html')).toBe('xml');
    expect(resolveLanguage('toml')).toBe('ini');
    expect(resolveLanguage('patch')).toBe('diff');
    expect(resolveLanguage('rs')).toBe('rust');
    expect(resolveLanguage('golang')).toBe('go');
    expect(resolveLanguage('md')).toBe('markdown');
  });

  it('reads only the first word of an info string', () => {
    expect(resolveLanguage('python title="app.py"')).toBe('python');
    expect(resolveLanguage('ts {1,3}')).toBe('typescript');
    expect(resolveLanguage('{.bash}')).toBe('bash');
    expect(resolveLanguage('js:line-numbers')).toBe('javascript');
  });

  it('falls back to plaintext', () => {
    expect(resolveLanguage('')).toBe('plaintext');
    expect(resolveLanguage(undefined)).toBe('plaintext');
    expect(resolveLanguage('brainfuck')).toBe('plaintext');
    expect(resolveLanguage('__proto__')).toBe('plaintext');
  });

  it('labels languages for the code header', () => {
    expect(languageLabel('ts')).toBe('TypeScript');
    expect(languageLabel('sh')).toBe('Shell');
    expect(languageLabel('html')).toBe('HTML');
    expect(languageLabel('toml')).toBe('TOML');
    expect(languageLabel('')).toBe('Text');
    expect(languageLabel('mermaid')).toBe('mermaid');
  });
});

describe('fenceState', () => {
  it('detects an unclosed fence and its info string', () => {
    expect(fenceState('hello\n```ts\nconst a = 1;')).toEqual({ open: true, info: 'ts' });
    expect(fenceState('hello\n```ts\nconst a = 1;\n```')).toEqual({ open: false, info: '' });
    expect(fenceState('~~~\ncode')).toEqual({ open: true, info: '' });
  });

  it('needs a matching closer at least as long as the opener', () => {
    expect(fenceState('````md\n```ts\nx\n```\nstill open').open).toBe(true);
    expect(fenceState('````md\n```ts\nx\n```\n````').open).toBe(false);
    expect(fenceState('```\n~~~\n').open).toBe(true);
  });

  it('does not treat inline triple backticks as a fence', () => {
    expect(fenceState('use ```code``` inline').open).toBe(false);
    expect(fenceState('```not a fence``` here').open).toBe(false);
  });
});

describe('splitBlocks', () => {
  it('splits on blank lines', () => {
    expect(splitBlocks('# Title\n\nPara one\nstill one\n\nPara two')).toEqual(['# Title', 'Para one\nstill one', 'Para two']);
  });

  it('never splits inside a fenced code block, closed or not', () => {
    const closed = 'intro\n\n```py\na = 1\n\nb = 2\n```\n\nafter';
    expect(splitBlocks(closed)).toEqual(['intro', '```py\na = 1\n\nb = 2\n```', 'after']);
    const open = 'intro\n\n```py\na = 1\n\nb = 2\n\n';
    expect(splitBlocks(open)).toEqual(['intro', '```py\na = 1\n\nb = 2\n\n']);
  });

  it('keeps earlier blocks identical as text streams in', () => {
    const full = '## Plan\n\n1. first\n2. second\n\nSome **bold** text and `code`.\n\n```ts\nexport const x = 1;\n```\n\nDone.';
    let previous: string[] = [];
    for (let i = 1; i <= full.length; i += 1) {
      const now = splitBlocks(full.slice(0, i));
      // every block except the last one of the previous step must be unchanged
      for (let b = 0; b < previous.length - 1; b += 1) expect(now[b]).toBe(previous[b]);
      expect(now.length).toBeGreaterThanOrEqual(previous.length);
      previous = now;
    }
    expect(previous).toHaveLength(5);
  });

  it('keeps loose lists and indented continuations in one block', () => {
    expect(splitBlocks('1. one\n\n2. two\n\n   more for two\n\nparagraph')).toEqual(['1. one\n\n2. two\n\n   more for two', 'paragraph']);
    expect(splitBlocks('- a\n\n- b')).toEqual(['- a\n\n- b']);
  });

  it('normalises CRLF and ignores leading and trailing blank lines', () => {
    expect(splitBlocks('\r\n\r\na\r\n\r\nb\r\n\r\n')).toEqual(['a', 'b']);
    expect(splitBlocks('')).toEqual([]);
  });
});

describe('healPartial', () => {
  it('closes dangling inline markers', () => {
    expect(healPartial('this is **bol')).toBe('this is **bol**');
    expect(healPartial('run `npm inst')).toBe('run `npm inst`');
    expect(healPartial('old ~~text')).toBe('old ~~text~~');
    expect(healPartial('done **bold** and more')).toBe('done **bold** and more');
  });

  it('holds back markers with nothing after them', () => {
    expect(healPartial('this is **')).toBe('this is ');
    expect(healPartial('this is *')).toBe('this is ');
    expect(healPartial('a **b** ~~')).toBe('a **b** ');
  });

  it('shows only the label of a half-written link', () => {
    expect(healPartial('see [the docs](https://exam')).toBe('see the docs');
    expect(healPartial('see [the do')).toBe('see the do');
    expect(healPartial('see [the docs](https://example.com) ok')).toBe('see [the docs](https://example.com) ok');
  });

  it('leaves code fences alone', () => {
    expect(healPartial('```ts\nconst a = `x')).toBe('```ts\nconst a = `x');
    expect(healPartial('```ts\nconst a = **')).toBe('```ts\nconst a = **');
  });

  it('does not count markers inside inline code', () => {
    expect(healPartial('glob `**/*.ts` matches')).toBe('glob `**/*.ts` matches');
  });
});

describe('decodeEntities', () => {
  it('decodes named and numeric entities and leaves unknown ones', () => {
    expect(decodeEntities('a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#39;')).toBe('a & b <c> "d" \'e\'');
    expect(decodeEntities('&#x41;&#66;')).toBe('AB');
    expect(decodeEntities('&bogus; &#xD800;')).toBe('&bogus; &#xD800;');
    expect(decodeEntities('plain')).toBe('plain');
  });
});

describe('parseDiff', () => {
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -10,4 +10,5 @@ export function a() {',
    ' const x = 1;',
    '-const y = 2;',
    '+const y = 3;',
    '+const z = 4;',
    ' return x;',
    '',
  ].join('\n');

  it('numbers lines from the hunk header', () => {
    const rows = parseDiff(diff);
    expect(rows.map((r) => r.kind)).toEqual(['meta', 'meta', 'meta', 'hunk', 'ctx', 'del', 'add', 'add', 'ctx']);
    expect(rows[4]).toMatchObject({ oldNo: 10, newNo: 10, text: 'const x = 1;' });
    expect(rows[5]).toMatchObject({ oldNo: 11, newNo: null, text: 'const y = 2;' });
    expect(rows[6]).toMatchObject({ oldNo: null, newNo: 11 });
    expect(rows[7]).toMatchObject({ oldNo: null, newNo: 12 });
    expect(rows[8]).toMatchObject({ oldNo: 12, newNo: 13 });
  });

  it('counts additions and removals', () => {
    expect(diffStats(parseDiff(diff))).toEqual({ added: 2, removed: 1 });
  });
});
