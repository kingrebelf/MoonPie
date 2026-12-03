import { createElement } from 'react';
import { Clapperboard } from 'lucide-react';
import type { WorkflowEntry } from '../registry';

const entry: WorkflowEntry = {
  slug: 'showrunner',
  title: 'Showrunner',
  tagline: 'One paragraph in, a narrated short film out: storyboard, moving shots, voice, score and sound.',
  description:
    'Write a premise, pick a length, a look and a cast. A storyboard appears: every shot has a line of narration, a picture and a camera note you can edit. Roll camera animates shot after shot while the narration is spoken and a score is composed; the timeline assembles them into one film you can nudge (swap a take, move a cut, change the levels) and export. Long films are a natural night job.',
  icon: createElement(Clapperboard, { size: 18 }),
  tone: 'gold',
  group: 'Make',
  scope: 'video',
  keywords: 'showrunner film movie storyboard animatic narration timeline shots roll camera',
  explainer: '/explainers/showrunner.mp4',
  poster: '/explainers/showrunner.jpg',
  badge: 'New',
  load: () => import('./ShowrunnerPage'),
  order: 10,
};

export default entry;
