/** The parts of the Library Brain page that are plain logic (tested in apps/web/test/workflows). */
import type { BrainSearchResponse, BrainStatus, BrainWhyKind } from '@moonpie/shared';

export const EXAMPLES = ['blue robot with a watering can', 'something at night in the snow', 'that door sound', 'a lighthouse'];

/** "1,204 of 1,260 looked at". */
export function progressText(status: Pick<BrainStatus, 'total' | 'looked'>): string {
  const n = (value: number): string => value.toLocaleString('en-US');
  return status.total === 0 ? 'Nothing in your Library yet' : `${n(status.looked)} of ${n(status.total)} looked at`;
}

/** The second half of the counter: what the indexer is doing. */
export function stateText(status: Pick<BrainStatus, 'state' | 'enabled' | 'mine'>): string {
  if (!status.enabled) return 'off on this server';
  if (!status.mine) return 'looking is off for you';
  return { indexing: 'indexing when idle', idle: 'up to date', waiting: 'waiting for the model', off: 'off' }[status.state];
}

/** Share looked at, 0 to 100. */
export function progressPercent(status: Pick<BrainStatus, 'total' | 'looked'>): number {
  return status.total > 0 ? Math.round((100 * status.looked) / status.total) : 0;
}

/** "7 results in 4 kinds". */
export function resultLine(found: Pick<BrainSearchResponse, 'total' | 'kinds' | 'mode'>): string {
  const kinds = Object.keys(found.kinds).length;
  if (found.total === 0) return 'Nothing matches that description yet.';
  return `${found.total} ${found.total === 1 ? 'result' : 'results'} in ${kinds} ${kinds === 1 ? 'kind' : 'kinds'}${found.mode === 'meaning' ? ', by words and by meaning' : ''}`;
}

/** The tone of a "why it matched" label. */
export function whyTone(kind: BrainWhyKind): 'accent' | 'gold' | 'info' | 'neutral' {
  if (kind === 'tag' || kind === 'seen') return 'accent';
  if (kind === 'your_tag') return 'gold';
  if (kind === 'heard' || kind === 'meaning') return 'info';
  return 'neutral';
}

/** A search that finds everything carrying a tag: the tag in quotes is not needed, the words are enough. */
export const tagQuery = (tag: string): string => tag;
