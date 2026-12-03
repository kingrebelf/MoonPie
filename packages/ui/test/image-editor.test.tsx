import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { OrientationGlyph } from '../src/media';

describe('OrientationGlyph', () => {
  it('turns the letter first and flips it after, in the server order (CSS applies the right-most function first)', () => {
    const out = renderToStaticMarkup(<OrientationGlyph edit={{ rotate: 90, flipX: true, flipY: false }} />);
    expect(out).toContain('transform:scale(-1, 1) rotate(90deg)');
  });
});
