import type { AppExplainer } from '../registry';

const explainer: AppExplainer = {
  slug: 'incidents',
  title: 'Incidents',
  tagline: 'What the watchdog checks, what went wrong, why, what to do, and who was told.',
  routes: ['/incidents'],
  video: '/explainers/app-incidents.mp4',
  poster: '/explainers/app-incidents.jpg',
};

export default explainer;
