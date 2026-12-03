import { createElement } from 'react';
import { Share2 } from 'lucide-react';
import type { WorkflowEntry } from '../registry';

const entry: WorkflowEntry = {
  slug: 'share-slices',
  title: 'Share Slices',
  tagline: 'Send a friend a link, not a file: a tidy page for a song, a picture, a video, a 3D model or a collection.',
  description:
    'Press Share on any result or collection. You get a link to a small read-only page, with an expiry, an optional passcode, a count of how often it was opened and a switch that ends it. Off until the owner turns it on in Settings → Security.',
  icon: createElement(Share2, { size: 18 }),
  tone: 'ice',
  group: 'Share',
  scope: null,
  keywords: 'share link public guest passcode expiry revoke send friend',
  explainer: '/explainers/share-slices.mp4',
  poster: '/explainers/share-slices.jpg',
  badge: 'New',
  load: () => import('./SharesPage'),
  order: 10,
};

export default entry;
