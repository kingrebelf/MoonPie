/** UI-35: "Load more" on the incidents list never shows an incident twice. */
import { describe, expect, it } from 'vitest';
import { mergeIncidentPages } from '../../src/pages/incidents/IncidentsPage';

describe('incident pages', () => {
  it('keeps page 1 first and drops older copies of the same incident', () => {
    const first = [{ id: 'c', v: 2 }, { id: 'b', v: 2 }];
    const older = [{ id: 'b', v: 1 }, { id: 'a', v: 1 }];
    expect(mergeIncidentPages(first, older)).toEqual([{ id: 'c', v: 2 }, { id: 'b', v: 2 }, { id: 'a', v: 1 }]);
  });
});
