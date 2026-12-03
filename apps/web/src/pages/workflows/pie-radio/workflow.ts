import { createElement } from 'react';
import { Radio } from 'lucide-react';
import type { WorkflowEntry } from '../registry';

const entry: WorkflowEntry = {
  slug: 'pie-radio',
  title: 'Pie Radio',
  tagline: 'Your own station: Library songs that fit, a host between songs, and new songs composed while you listen.',
  description: 'Pick a station or describe one. Music starts at once from your Library; a host names the songs and says the time; new songs in the station\'s style are composed in the background at low priority. Thumbs up and down steer it.',
  icon: createElement(Radio, { size: 18 }),
  tone: 'gold',
  group: 'Explore',
  scope: 'sound',
  keywords: 'radio station music playlist host dj listen songs compose lo-fi',
  explainer: '/explainers/pie-radio.mp4',
  poster: '/explainers/pie-radio.jpg',
  badge: 'New',
  order: 20,
  load: () => import('./PieRadioPage'),
};

export default entry;
