import { lazy, Suspense } from 'react';
import { Skeleton } from '@moonpie/ui';

// The playground pulls the code block (highlight.js): its own chunk, loaded when the tab opens.
const Playground = lazy(() => import('./decisions/DecisionsPanel'));

/** The Decisions tab of the studio: OpenJev's playground. Nothing is drawn without the `decisions` scope. */
export function DecisionsPanel({ canUse }: { canUse: boolean }) {
  if (!canUse) return null;
  return (
    <Suspense fallback={<Skeleton height={420} radius={18} />}>
      <Playground />
    </Suspense>
  );
}
