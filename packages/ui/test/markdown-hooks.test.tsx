import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown, MarkdownHooksContext, type MarkdownHooks } from '../src/markdown';

const hooks: MarkdownHooks = {
  code: (c) => (c === 'radon.html' ? <a data-file={c}>{c}</a> : undefined),
  text: (t) => (t.includes('notes.md') ? t.split('notes.md').flatMap((p, i) => (i ? [<b key={i}>notes.md</b>, p] : [p])) : undefined),
};

describe('Markdown render hooks', () => {
  it('renders hooked code spans and text, and keeps the default otherwise', () => {
    const html = renderToStaticMarkup(
      <MarkdownHooksContext.Provider value={hooks}>
        <Markdown source={'Created `radon.html` and `other.js`; see notes.md.\n\n- item notes.md'} />
      </MarkdownHooksContext.Provider>,
    );
    expect(html).toContain('<a data-file="radon.html">radon.html</a>');
    expect(html).toContain('<code class="mp-md-code">other.js</code>');
    expect(html).toContain('see <b>notes.md</b>.');
    expect(html).toContain('item <b>notes.md</b>');
  });

  it('never passes link text to the text hook, and renders as before without hooks', () => {
    const source = '[notes.md](https://example.com) and `radon.html`';
    const withHooks = renderToStaticMarkup(
      <MarkdownHooksContext.Provider value={hooks}>
        <Markdown source={source} />
      </MarkdownHooksContext.Provider>,
    );
    expect(withHooks).not.toContain('<b>notes.md</b>');
    const plain = renderToStaticMarkup(<Markdown source={source} />);
    expect(plain).toContain('<code class="mp-md-code">radon.html</code>');
    expect(plain).not.toContain('data-file');
  });
});

describe('Markdown relativeLinks={false} (SEC-34)', () => {
  it('shows a relative link as text and keeps absolute ones', () => {
    const html = renderToStaticMarkup(<Markdown source="[report](report.html) and [site](https://example.com) and [up](#top)" relativeLinks={false} />);
    expect(html).not.toContain('href="report.html"');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('href="#top"');
    expect(renderToStaticMarkup(<Markdown source="[report](report.html)" />)).toContain('href="report.html"');
  });
});
