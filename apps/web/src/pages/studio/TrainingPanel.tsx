import { lazy, Suspense } from 'react';
import { Skeleton } from '@moonpie/ui';

// The studio pulls the chart kit and the wizard: its own chunk, loaded when the tab opens.
const Studio = lazy(() => import('./training/TrainingPanel'));

/** The Train tab of the studio: the shared Training studio. Nothing is drawn without the `training` scope. */
export function TrainingPanel({ canUse }: { canUse: boolean }) {
  if (!canUse) return null;
  return (
    <Suspense fallback={<Skeleton height={520} radius={18} />}>
      <Studio />
    </Suspense>
  );
}
