/**
 * The "Only mine" / "Everyone" switch of the pages that list generations (app/ownerView.ts). Shown only to the owner
 * and admins; everyone else only ever sees their own work, so there is nothing to choose.
 */
import { Segmented } from '@moonpie/ui';
import type { OwnerView } from '../api';

export const OWNER_VIEW_OPTIONS = [
  { value: 'me', label: 'Only mine', title: 'Only what this account made' },
  { value: 'all', label: 'Everyone', title: "Every account's generations" },
] as const;

export function OwnerToggle({ value, onChange, canSeeAll, className }: { value: OwnerView; onChange: (view: OwnerView) => void; canSeeAll: boolean; className?: string }) {
  if (!canSeeAll) return null;
  return <Segmented<OwnerView> size="sm" aria-label="Whose generations" className={className} value={value} onChange={onChange} options={OWNER_VIEW_OPTIONS} />;
}
