import { createElement } from 'react';
import { Package } from 'lucide-react';
import type { WorkflowEntry } from '../registry';

const entry: WorkflowEntry = {
  slug: 'prop-shop',
  title: 'Prop Shop',
  tagline: 'Describe a set of props and get a pack of matching, game-ready 3D models.',
  description:
    'Write "twelve props for an abandoned subway station". You get a style card and a sheet of concept pictures in one look; approve them or paint any again. The approved ones are cut out and turned into 3D as a background job, then exported reduced, with the pivot at the bottom and a sensible height, into one zip.',
  icon: createElement(Package, { size: 18 }),
  tone: 'gold',
  group: 'Make',
  scope: '3d',
  keywords: 'props 3d models assets pack game godot unity unreal trellis concept contact sheet',
  explainer: '/explainers/prop-shop.mp4',
  poster: '/explainers/prop-shop.jpg',
  badge: 'New',
  load: () => import('./PropShopPage'),
  order: 40,
};

export default entry;
