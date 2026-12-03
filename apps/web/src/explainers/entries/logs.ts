import type { AppExplainer } from '../registry';

const explainer: AppExplainer = {
  slug: 'logs',
  title: 'Logs',
  tagline: 'Read what the server and each worker wrote, live: follow, filter and search.',
  routes: ['/logs'],
  video: '/explainers/app-logs.mp4',
  poster: '/explainers/app-logs.jpg',
};

export default explainer;
