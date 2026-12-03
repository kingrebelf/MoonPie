import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Tabs } from '../src/components/data';

// UI-40: the desktop's team strip uses the shared Tabs; a worker tab can be hidden with its × or the Delete key.
describe('closable tabs', () => {
  it('renders the × beside the tab, out of the tab order, with its own name', () => {
    const html = renderToStaticMarkup(createElement(Tabs, {
      value: 'a',
      onChange: () => {},
      tabs: [
        { id: 'a', label: 'Main', testId: 'tab-a' },
        { id: 'b', label: 'Ada', onClose: () => {}, closeLabel: 'Hide Ada', title: 'Ada · running' },
      ],
    }));
    expect(html).toContain('data-testid="tab-a"');
    expect(html).toMatch(/<span role="presentation" class="mp-tab__wrap"><button[^>]*role="tab"[^>]*title="Ada · running"/);
    expect(html).toMatch(/<button type="button" class="mp-tab__close" tabindex="-1" aria-label="Hide Ada">/);
    // Only the main tab is plain; it has no close button.
    expect(html.match(/mp-tab__close/g)?.length).toBe(1);
  });
});
