import { createElement } from 'react';
import { BrainCircuit } from 'lucide-react';
import type { WorkflowEntry } from '../registry';

const entry: WorkflowEntry = {
  slug: 'library-brain',
  title: 'Library Brain',
  tagline: 'Find anything you ever made by describing it.',
  description: 'In idle moments a vision model looks at your Library and writes a short description and tags for every result; speech and songs add their words. Search "blue robot with a watering can" and get pictures, 3D, video and sound at once, then browse by the tags it added or press More like this.',
  icon: createElement(BrainCircuit, { size: 18 }),
  tone: 'ice',
  group: 'Explore',
  // Any generator scope opens it (the routes read the caller's own Library, kind by kind).
  scope: null,
  keywords: 'search library find describe tags captions semantic similar duplicates collections reel',
  explainer: '/explainers/library-brain.mp4',
  poster: '/explainers/library-brain.jpg',
  badge: 'New',
  load: () => import('./LibraryBrainPage'),
  order: 20,
};

export default entry;
