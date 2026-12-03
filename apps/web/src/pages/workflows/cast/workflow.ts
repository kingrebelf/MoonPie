import { createElement } from 'react';
import { UsersRound } from 'lucide-react';
import type { WorkflowEntry } from '../registry';

const entry: WorkflowEntry = {
  slug: 'cast',
  title: 'Cast',
  tagline: 'Create a character once (a look, a voice, a short bio) and use it in every studio.',
  description:
    'Describe someone in a sentence. Moon-Pie drafts a character sheet: a portrait, side, back and full-body views, a voice to audition and a short bio. From then on the Cast button in the Image, Video, Voice and Avatar studios, and Showrunner, puts the same character in your work, so it looks and sounds the same everywhere.',
  icon: createElement(UsersRound, { size: 18 }),
  tone: 'orchid',
  group: 'Make',
  scope: 'images',
  keywords: 'cast character sheet portrait voice persona consistent reference twin',
  explainer: '/explainers/cast.mp4',
  poster: '/explainers/cast.jpg',
  badge: 'New',
  load: () => import('./CastPage'),
  order: 20,
};

export default entry;
