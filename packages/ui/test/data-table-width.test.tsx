/** UI-34: columns hide by the table's container width, and hidden ones with `secondary` fold under the first column. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DataTable, splitColumns, type Column } from '../src/components/data';

type Row = { id: string; vram: number };
const columns: Column<Row>[] = [
  { id: 'model', header: 'Model', cell: (r) => r.id },
  { id: 'vram', header: 'VRAM', hideBelow: 1320, cell: (r) => `${r.vram} MB`, secondary: (r) => `VRAM ${r.vram} MB` },
  { id: 'ttl', header: 'Idle', hideBelow: 1700, cell: () => '3 min' },
];

describe('table columns by container width', () => {
  it('a 900 px container hides VRAM even in a 1600 px window, and folds it as secondary text', () => {
    const { shown, folded } = splitColumns(columns, 900);
    expect(shown.map((c) => c.id)).toEqual(['model']);
    expect(folded.map((c) => c.id)).toEqual(['vram']);
    expect(splitColumns(columns, 1600).shown.map((c) => c.id)).toEqual(['model', 'vram']);
  });

  it('renders the folded value under the first cell', () => {
    // No window on the server render: the fallback width (1440) applies, so Idle (1700) is hidden, VRAM shown.
    const narrow: Column<Row>[] = [columns[0]!, { ...columns[1]!, hideBelow: 1500 }];
    const html = renderToStaticMarkup(createElement(DataTable<Row>, { columns: narrow, rows: [{ id: 'flux', vram: 12000 }], rowKey: (r) => r.id }));
    expect(html).toContain('mp-td__secondary');
    expect(html).toContain('VRAM 12000 MB');
    expect(html).not.toContain('<th scope="col" style="">VRAM');
  });
});
