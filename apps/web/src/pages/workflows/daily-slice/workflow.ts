import { createElement } from 'react';
import { Sunrise } from 'lucide-react';
import type { WorkflowEntry } from '../registry';

const entry: WorkflowEntry = {
  slug: 'daily-slice',
  title: 'Daily Slice',
  tagline: 'A short briefing at a time you choose: what your agents, jobs and server did while you were away.',
  description: 'At the set time a host reads a rundown of your own server: scheduled runs and agent sessions, finished jobs and new results, incidents and disk space, and what is scheduled today. It arrives in your linked chats as a voice note (or a video, or text) and stays here to play again.',
  icon: createElement(Sunrise, { size: 18 }),
  tone: 'rose',
  group: 'Automate',
  scope: null,
  keywords: 'daily slice briefing morning report digest summary notification voice note schedule',
  explainer: '/explainers/daily-slice.mp4',
  poster: '/explainers/daily-slice.jpg',
  badge: 'New',
  order: 20,
  load: () => import('./DailySlicePage'),
};

export default entry;
