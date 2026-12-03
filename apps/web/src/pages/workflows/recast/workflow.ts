import { createElement } from 'react';
import { PersonStanding } from 'lucide-react';
import type { WorkflowEntry } from '../registry';

/** Recast: the same video with another character (the form itself is a mode of the Video studio). */
const entry: WorkflowEntry = {
  slug: 'recast',
  title: 'Recast',
  tagline: 'Swap the person in a video for a different character who moves the same way.',
  description:
    'Upload a clip with a person in it and one to four pictures of a new character. The scene, the camera and every movement stay; the person is repainted as the new character. The voice can be changed to one from your voice library at the same timing, so the lips still match.',
  icon: createElement(PersonStanding, { size: 18 }),
  tone: 'orchid',
  group: 'Make',
  scope: 'video',
  keywords: 'recast swap character replace person actor video voice changer lip sync pose',
  explainer: '/explainers/recast.mp4',
  poster: '/explainers/recast.jpg',
  badge: 'New',
  order: 30,
  load: () => import('./RecastWorkflow'),
};

export default entry;
