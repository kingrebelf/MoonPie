/** Translate (docs/TRANSLATE.md): the line-by-line table of adapted lyrics shown in the dialog and the job details. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TranslateLanguagePicker, TranslationLines } from '../src/translate';

describe('the lyrics table', () => {
  it('shows each sung line with its literal meaning and both syllable counts, tags as rows of their own', () => {
    const html = renderToStaticMarkup(createElement(TranslationLines, {
      lines: [
        { tag: '[Verse]' },
        { sung: 'Camino solo bajo la luna', literal: 'I walk alone under the moon', syllables_source: 8, syllables: 10 },
        { sung: 'Llevo mi pasado como una cadena oxidada', literal: 'I wear my past like a rusted chain', syllables_source: 9, syllables: 15 },
      ],
    }));
    expect(html).toContain('<td colSpan="3">[Verse]</td>');
    expect(html).toContain('Camino solo bajo la luna</td><td class="tr-lines__literal">I walk alone under the moon</td>');
    // Within two syllables: plain; further off: flagged.
    expect(html).toContain('<td class="tr-lines__syl">8 → 10</td>');
    expect(html).toContain('<td class="tr-lines__syl is-off">9 → 15</td>');
  });
});

describe('the language picker', () => {
  it('lists only the targets given, names a stand-in engine and shows its note', () => {
    const targets = [
      { language: 'fr', name: 'French', engine: 'chatterbox_mtl', engine_label: 'Chatterbox Multilingual', go_between: true, note: 'Chatterbox cannot speak French: Chatterbox Multilingual speaks it in the same cloned voice.' },
      { language: 'en', name: 'English', engine: 'chatterbox', engine_label: 'Chatterbox', go_between: false, note: null },
    ];
    const html = renderToStaticMarkup(createElement(TranslateLanguagePicker, { targets, value: 'fr', onChange: () => undefined }));
    expect(html).toContain('>French · via Chatterbox Multilingual</option>');
    expect(html).toContain('>English</option>');
    expect(html).toContain('Go-between');
    expect(html).toContain('speaks it in the same cloned voice.');
    expect(renderToStaticMarkup(createElement(TranslateLanguagePicker, { targets, value: 'en', onChange: () => undefined }))).not.toContain('tr-note');
  });
});
