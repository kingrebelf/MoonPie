import type { AppExplainer } from '../registry';

const explainer: AppExplainer = {
  slug: 'queue',
  title: 'Job queue',
  tagline: 'Every generator job the server is working on: who waits, move one to the front, change its priority, cancel.',
  routes: ['/queue'],
  video: '/explainers/app-queue.mp4',
  poster: '/explainers/app-queue.jpg',
};

export default explainer;
