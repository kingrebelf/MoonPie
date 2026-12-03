import { createElement } from 'react';
import { AudioLines } from 'lucide-react';
import type { WorkflowEntry } from '../registry';

/** Foley: "Add sound" on a video (docs/FOLEY.md). Also on every video card of the Studio and in its details. */
const entry: WorkflowEntry = {
  slug: 'foley',
  title: 'Foley',
  tagline: 'Every video Moon-Pie makes is silent. One button watches the clip and gives it sound.',
  description: 'Moon-Pie looks at a clip, proposes the sounds it needs, makes the ones you tick and mixes them under the picture as a new clip. The silent original is never changed.',
  icon: createElement(AudioLines, { size: 18 }),
  tone: 'mint',
  group: 'Make',
  scope: 'video',
  keywords: 'foley sound effects add sound video soundtrack cue sheet ambience score',
  explainer: '/explainers/foley.mp4',
  poster: '/explainers/foley.jpg',
  badge: 'New',
  load: () => import('./FoleyPage'),
  order: 30,
};

export default entry;
