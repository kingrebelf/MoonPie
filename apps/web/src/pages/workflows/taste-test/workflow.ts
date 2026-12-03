import { createElement } from 'react';
import { FlaskConical } from 'lucide-react';
import type { WorkflowEntry } from '../registry';

const entry: WorkflowEntry = {
  slug: 'taste-test',
  title: 'Taste Test',
  tagline: 'Blind tastings between your models, with a leaderboard built from your own votes.',
  description: 'Ask anything. The answers of two or more models arrive as A, B and C with the names hidden. Pick the one you like: the names turn over and your rating for that kind of task moves. Works for chat models, voices, sound effects and music.',
  icon: createElement(FlaskConical, { size: 18 }),
  tone: 'gold',
  group: 'Explore',
  // Any of the llm, voice or sound scopes opens it (the page shows the kinds this account may taste).
  scope: null,
  keywords: 'blind test compare models leaderboard elo arena vote rating which model is better lora',
  explainer: '/explainers/taste-test.mp4',
  poster: '/explainers/taste-test.jpg',
  badge: 'New',
  load: () => import('./TasteTestPage'),
  order: 10,
};

export default entry;
