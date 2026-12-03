import { createElement } from 'react';
import { Flame } from 'lucide-react';
import type { WorkflowEntry } from '../registry';

/** Oven Window: the full-screen wall view lives at `/oven`; this card explains it and opens it. */
const entry: WorkflowEntry = {
  slug: 'oven-window',
  title: 'Oven Window',
  tagline: 'A full-screen, living view of what the box is baking, for a spare screen on the wall.',
  description: 'One oven per GPU glows warmer as the card heats up. Through each window you see the model and the job inside; waiting jobs sit on trays, finished results slide onto a shelf. It only watches: nothing on it can change anything.',
  icon: createElement(Flame, { size: 18 }),
  tone: 'gold',
  group: 'Explore',
  scope: 'monitor:read',
  keywords: 'oven window wall screen tv tablet kiosk ambient gpu temperature queue progress dashboard',
  explainer: '/explainers/oven-window.mp4',
  poster: '/explainers/oven-window.jpg',
  badge: 'New',
  load: () => import('./OvenWindowPage'),
  order: 30,
};

export default entry;
