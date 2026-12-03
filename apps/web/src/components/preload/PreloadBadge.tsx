import { MemoryStick } from 'lucide-react';
import { Badge } from '@moonpie/ui';
import { badgeFor } from './logic';
import { usePreloadStatus } from './usePreload';

/**
 * "Pinned", "Warm 87%", "Warming 42%" next to a model, from `GET /api/preload`. Shows nothing when the model is off,
 * when the server has no preload routes, or when the request fails: it is a hint, never an error.
 */
export function PreloadBadge({ id }: { id: string }) {
  const q = usePreloadStatus({ slow: true });
  const b = badgeFor(q.error ? undefined : q.data, id);
  if (!b) return null;
  return <Badge size="sm" tone={b.tone} icon={<MemoryStick size={11} />} title={b.title} data-testid={`preload-badge-${id}`}>{b.text}</Badge>;
}
