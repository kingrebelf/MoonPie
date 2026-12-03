import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { documentTitle, pageDocTitle } from '../../src/components/Page';

// UI-36: every page names the browser tab ("Library · Moon-Pie"), not just "Moon-Pie".
describe('document titles', () => {
  it('puts the page name first', () => {
    expect(documentTitle('Library')).toBe('Library · Moon-Pie');
    expect(documentTitle(null)).toBe('Moon-Pie');
  });

  it('uses a plain-text title, or docTitle when the title is a node', () => {
    expect(pageDocTitle('Library')).toBe('Library');
    expect(pageDocTitle(createElement('span', null, 'x'))).toBeNull();
    expect(pageDocTitle(createElement('span', null, 'x'), 'My session')).toBe('My session');
  });
});
